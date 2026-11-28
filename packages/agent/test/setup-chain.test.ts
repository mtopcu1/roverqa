// Setup-chain hint (Round A): change a preference, check other screens, then change it back.
import type { ScreenDescription } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { preferenceControls, preferenceToggleOf, SETUP_CHAIN_SCREENS, SetupChain } from '../src/explore/setup-chain.js';
import { SessionHost } from '../src/host/session.js';
import { VisionClient } from '../src/vision/client.js';
import { parseDescription } from '../src/vision/describe.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

const SETTINGS_REPLY = JSON.stringify({
  ...CANNED_DESCRIPTION,
  elements: ['Dark mode [toggle]', 'Language [select]', 'Save [button]'],
});
const settings = parseDescription(SETTINGS_REPLY).description;
const plain = (extra: Partial<ScreenDescription> = {}): ScreenDescription => ({
  ...settings,
  elements: [],
  primary_controls: [],
  ...extra,
});

describe('preference detection', () => {
  it('finds preference controls by label', () => {
    expect(preferenceControls(settings)).toEqual(['theme', 'language']);
    expect(preferenceControls(plain({ primary_controls: ['Compact view', 'Export'] }))).toEqual(['density']);
    expect(preferenceControls(plain())).toEqual([]);
  });

  it('a bare "Dark" counts only on a toggle-like element', () => {
    const el = (type: 'text' | 'toggle') => ({ label: 'Dark', type, region: null, confidence: 'high' as const, occluded: false });
    expect(preferenceControls(plain({ elements: [el('text')] }))).toEqual([]);
    expect(preferenceControls(plain({ elements: [el('toggle')] }))).toEqual(['theme']);
  });

  it.each([
    ['switch to dark mode', 'theme'],
    ['set the language to German', 'language'],
    ['select Compact density', 'density'],
    ['change the time zone to UTC', 'time zone'],
    ['click the Save button', null],
    ['read the language section', null],
  ])('%s → %s', (instruction, kind) => {
    expect(preferenceToggleOf(instruction)).toBe(kind);
  });
});

describe('SetupChain', () => {
  it('offers once per screen, follows a change across other screens, then lets go', () => {
    const c = new SetupChain();
    expect(c.step('settings', settings, null)).toMatch(/sets the theme \/ language\. Try a setup chain/);
    expect(c.step('settings', settings, null)).toBeNull();
    expect(c.step('settings', settings, 'theme')).toMatch(/theme is changed\. Now visit 3 other screens/);
    expect(c.step('settings', settings, null)).toBeNull();
    expect(c.step('list', plain(), null)).toMatch(/1 of 3 other screens/);
    expect(c.step('list', plain(), null)).toBeNull();
    expect(c.step('detail', plain(), null)).toMatch(/2 of 3/);
    expect(c.step('dialog', plain(), null)).toMatch(/Setup chain done: 3 screens/);
    expect(c.step('other', plain(), null)).toBeNull();
    expect(SETUP_CHAIN_SCREENS).toBe(3);
  });

  it('ends the chain when it is changed back after fewer screens, instead of starting a new one', () => {
    const c = new SetupChain();
    c.step('settings', settings, 'theme');
    expect(c.step('list', plain(), null)).toMatch(/1 of 3/);
    const back = c.step('settings', settings, 'theme');
    expect(back).not.toMatch(/Now visit 3 other screens/);
    expect(back).toMatch(/Setup chain ended after 1 of 3 screens/);
    expect(c.step('detail', plain(), null)).toBeNull();
  });

  it('flags changing it straight back', () => {
    const c = new SetupChain();
    c.step('settings', settings, 'theme');
    expect(c.step('settings', settings, 'theme')).toMatch(/changed the theme again before checking other screens/);
  });
});

describe('in the session', () => {
  let vision: MockVision;
  beforeAll(async () => {
    vision = await new MockVision(() => SETTINGS_REPLY).start();
  });
  afterAll(() => vision.stop());

  const make = (on: boolean) => {
    const hands = new FakeHands(SCREENS.list, [{ after: SCREENS.detail }, { after: SCREENS.dialog }]);
    const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
    const ctx = { ...sessionContext({ mode: 'discovery' }), brain: { setup_chain_hints: on, action_coverage_hints: false } as never };
    return new SessionHost(ctx, hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
  };

  it('puts the hint on the act output and counts it', async () => {
    const host = make(true);
    const a = (await host.call('act', { instruction: 'click the Save button' })) as { hints?: string[] };
    expect(a.hints?.[0]).toMatch(/Try a setup chain/);
    const b = (await host.call('act', { instruction: 'switch to dark mode' })) as { hints?: string[] };
    expect(b.hints?.[0]).toMatch(/theme is changed/);
    expect(host.pendingCounterSnapshot).toMatchObject({ preference_toggles: 1 });
  });

  it('is silent when switched off', async () => {
    const host = make(false);
    const a = (await host.call('act', { instruction: 'switch to dark mode' })) as { hints?: string[] };
    expect(a.hints).toBeUndefined();
    expect(host.pendingCounterSnapshot.preference_toggles).toBeUndefined();
  });
});
