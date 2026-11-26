// Action-type coverage (Round A): kinds of actions per screen, the persona-aware "not tried here yet" hint, and the
// browser actions (history Back, a narrow window) Rover performs itself.
import { presetPersonas, ScreenDescription, Step } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionCoverage, actionKindsOf, applicableKinds, browserActionOf, HINT_MAX_KINDS, personaStyle } from '../src/explore/actions.js';
import { SessionHost } from '../src/host/session.js';
import { renderToolOutput } from '../src/mcp/render.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

const desc = (elements: { label: string; type: string }[], extra: Partial<ScreenDescription> = {}): ScreenDescription =>
  ScreenDescription.parse({
    app_area: 'Tasks',
    screen_kind: 'form',
    title: null,
    nav_selected: null,
    overlay: null,
    regions: [],
    primary_controls: [],
    anomalies: [],
    scrollable: { vertical: false, horizontal: false },
    more_content: { below: false, right: false },
    elements: elements.map((e) => ({ ...e, region: null, confidence: 'high' })),
    counters: [],
    occlusions: [],
    ...extra,
  });

const FORM = desc([
  { label: 'Title', type: 'input' },
  { label: 'Save', type: 'button' },
]);
const SETTINGS = desc([
  { label: 'Dark mode', type: 'toggle' },
  { label: 'Language', type: 'select' },
]);
const sub = (action_type: string, extra: { typed_text?: string; key_name?: string } = {}) => ({
  kind: 'action' as const,
  action_type,
  typed_text: extra.typed_text ?? null,
  key_name: extra.key_name ?? null,
});

describe('action kinds', () => {
  it('classifies instructions and Midscene actions', () => {
    expect([...actionKindsOf('press Escape', [sub('KeyboardPress', { key_name: 'Escape' })])]).toEqual(['escape']);
    expect([...actionKindsOf("type 'c++' into Search and press Enter", [sub('Input', { typed_text: 'c++' })])]).toEqual(['odd_chars']);
    expect([...actionKindsOf('type a long text', [sub('Input', { typed_text: 'x'.repeat(300) })])]).toEqual(['long_text']);
    expect([...actionKindsOf('click Save with the Title field empty', [sub('Tap')])]).toEqual(['empty_submit']);
    expect([...actionKindsOf('double-click Save', [sub('DoubleClick')])]).toEqual(['double_click']);
    expect([...actionKindsOf('toggle Dark mode', [sub('Tap')])]).toEqual(['theme_toggle']);
    expect([...actionKindsOf('go back', [], 'back')]).toEqual(['back']);
    expect([...actionKindsOf('click Save', [sub('Tap')])]).toEqual([]);
  });

  it('recognises browser actions only as whole instructions', () => {
    expect(browserActionOf('Go back.')).toBe('back');
    expect(browserActionOf('press the browser back button')).toBe('back');
    expect(browserActionOf('go back to the list and open the first task')).toBeNull();
    expect(browserActionOf('click the Back link')).toBeNull();
    expect(browserActionOf('resize the window to mobile width')).toBe('resize_narrow');
    expect(browserActionOf('restore the window size')).toBe('resize_restore');
  });

  it('knows the persona style from its text', () => {
    expect(personaStyle({ name: 'Chaos monkey', system_prompt: 'You try to break the app with absurd input.' })).toBe('chaos');
    expect(personaStyle({ name: 'Keyboard-only user', system_prompt: 'You use only the keyboard: no mouse.' })).toBe('keyboard');
    expect(personaStyle({ name: 'Newcomer', system_prompt: 'You are new here.' })).toBe('default');
    expect(personaStyle(null)).toBe('default');
    // The preset cast: Daniel tabs, Max breaks things, everyone else explores.
    const style = Object.fromEntries(presetPersonas().map((p) => [p.id, personaStyle(p)]));
    expect(style).toMatchObject({ per_keyboard: 'keyboard', per_saboteur: 'chaos', per_grandpa: 'default', per_admin: 'default' });
  });

  it('offers only kinds that fit the screen, in the persona order', () => {
    expect(applicableKinds(SETTINGS, 'default')).toEqual(['back', 'escape', 'theme_toggle', 'resize']);
    expect(applicableKinds(FORM, 'chaos').slice(0, 3)).toEqual(['odd_chars', 'long_text', 'empty_submit']);
    expect(applicableKinds(FORM, 'keyboard')).not.toContain('double_click');
  });

  it('hints at most a few untried kinds in one line, and nothing once all were tried', () => {
    const c = new ActionCoverage();
    const h = c.hint('s1', FORM, 'default')!;
    expect(h).toMatch(/^Not tried here yet: Back .*; Escape .*; odd characters .*\.$/);
    expect(h.split('; ')).toHaveLength(HINT_MAX_KINDS);
    c.note('s1', ['back', 'escape']);
    expect(c.hint('s1', FORM, 'default')).toMatch(/^Not tried here yet: odd characters/);
    c.note('s1', ['odd_chars', 'empty_submit', 'double_click', 'resize', 'long_text']);
    expect(c.hint('s1', FORM, 'default')).toBeNull();
    expect(c.hint('s2', FORM, 'default')).not.toBeNull();
  });
});

class BrowserFakeHands extends FakeHands {
  readonly browserActions: string[] = [];
  async browserAction(a: 'back' | 'resize_narrow' | 'resize_restore') {
    this.browserActions.push(a);
    this.current = SCREENS.detail;
    return { ok: true, detail: a === 'back' ? 'browser Back' : 'window resized' };
  }
}

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision((req) =>
    req.prompt.includes('yes/no question')
      ? JSON.stringify({ answer: 'yes', explanation: 'it is' })
      : JSON.stringify({ ...CANNED_DESCRIPTION, elements: ['Title|input|main|high', 'Save|button|main|high'] }),
  ).start();
});
afterAll(() => vision.stop());

function make(persona: { name: string; system_prompt: string; hints: string[] }, hintsOn = true) {
  const hands = new BrowserFakeHands(SCREENS.list, [{ after: SCREENS.detail }, { after: SCREENS.list }, { after: SCREENS.detail }]);
  const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
  const host = new SessionHost(
    sessionContext({ mode: 'discovery', persona, brain: { ...defaultsOff(hintsOn) } }),
    hands,
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  return { host, hands, link };
}
const defaultsOff = (hints: boolean) => ({
  context_reset: { enabled: false, after_steps: 20, at_area_change: true },
  autopilot_obvious_steps: false,
  action_coverage_hints: hints,
  setup_chain_hints: false,
});
const steps = (link: FakeLink) => (link.of('step') as { step: unknown }[]).map((p) => Step.parse(p.step));
const CHAOS = { name: 'Chaos monkey', system_prompt: 'You try to break the app with absurd input.', hints: [] };
const PLAIN = { name: 'Newcomer', system_prompt: 'You are new here.', hints: [] };

describe('action coverage in the session', () => {
  it('"go back" runs browser Back (not Midscene), counts the kind and is never retried', async () => {
    const { host, hands, link } = make(PLAIN);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'go back' });
    expect(hands.browserActions).toEqual(['back']);
    expect(hands.acts).toEqual([]);
    expect(r.actions).toEqual(['GoBack']);
    expect(steps(link).at(-1)!.result.counters).toMatchObject({ 'action_kind.back': 1 });
  });

  it('chaos monkey gets the hint after every act; a default persona on arrival only', async () => {
    const chaos = make(CHAOS);
    await chaos.host.call('look', {});
    const a = await chaos.host.call('act', { instruction: 'click Save' });
    const b = await chaos.host.call('act', { instruction: 'click Save' });
    expect(a.hints?.[0]).toMatch(/^Not tried here yet: odd characters/);
    expect(b.hints?.[0]).toMatch(/^Not tried here yet/);
    expect(renderToolOutput('act', b)).toMatch(/Not tried here yet/);

    const plain = make(PLAIN);
    await plain.host.call('look', {});
    await plain.host.call('act', { instruction: 'click Save' });
    const second = await plain.host.call('act', { instruction: 'click Save' });
    expect(second.hints).toBeUndefined();
  });

  it('the checklist tool carries the hint; the switch turns all of it off', async () => {
    const on = make(PLAIN);
    await on.host.call('look', {});
    expect((await on.host.call('checklist', {})).hints?.[0]).toMatch(/^Not tried here yet: Back/);

    const off = make(PLAIN, false);
    await off.host.call('look', {});
    expect((await off.host.call('checklist', {})).hints).toBeUndefined();
    await off.host.call('act', { instruction: 'go back' });
    expect(off.hands.browserActions).toEqual([]);
    expect(off.hands.acts).toEqual(['go back']);
  });
});
