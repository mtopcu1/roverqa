// One screen identity: the agent's identity key and canonical text equal control's for the same raw description, and
// the agent sends the description as described (control re-derives from the stored text). Decision M2, identity v3.
import type { IdentityKey, ScreenDescription } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { Observer } from '../src/host/observer.js';
import { SteeringLoop } from '../src/host/steering.js';
import { StepRecorder } from '../src/host/steps.js';
import { imageRefFor } from '../src/image/png.js';
import type { VisionCaller } from '../src/vision/client.js';
import { canonicalText, identityKey, parseDescription, projectKeyContext } from '../src/vision/describe.js';
import { FakeLink, SCREENS, sessionContext } from './helpers/fixtures.js';
import { CANNED_DESCRIPTION } from './helpers/mock-vision.js';

/** Control's identity functions. Loaded by path: the agent package does not depend on control. */
interface ControlIdentity {
  deriveIdentityKey(d: ScreenDescription, ctx: { appNames: readonly string[] }): IdentityKey;
  deriveCanonicalText(d: ScreenDescription, key: IdentityKey): string;
  screenName(key: IdentityKey): string;
}
const control = (await import(new URL('../../control/src/memory/identity.ts', import.meta.url).href)) as ControlIdentity;

const base: ScreenDescription = {
  app_area: 'Tasks',
  screen_kind: 'list',
  title: 'All tasks',
  nav_selected: 'Tasks',
  overlay: null,
  regions: ['header', 'main list'],
  primary_controls: [],
  anomalies: [],
  scrollable: { vertical: false, horizontal: false },
  more_content: { below: false, right: false },
  elements: [],
  counters: [],
  occlusions: [],
};

/** A description as the describer answered it, before any agent-side clean-up. */
const raw = (patch: Partial<ScreenDescription>) => parseDescription(JSON.stringify({ ...base, ...patch })).description;

const CASES: [string, Partial<ScreenDescription>][] = [
  ['plain area', {}],
  ['plural area', { app_area: 'Tasks' }],
  ['singular area', { app_area: 'Task' }],
  ['kind word in the area', { app_area: 'Tasks List' }],
  ['generic suffix in the area', { app_area: 'Settings page' }],
  ['theme word in the area', { app_area: 'Tasks (dark mode)' }],
  ['theme word without brackets', { app_area: 'Dark Settings' }],
  ['theme word in the title', { title: 'All tasks dark' }],
  ['overlay with an id', { overlay: 'Edit WEB-1' }],
  ['overlay with a quoted title', { overlay: 'Delete "Launch copy" confirmation' }],
  ['overlay with a generic suffix', { overlay: 'New task dialog' }],
  ['overlay after a separator', { overlay: 'Edit task: Write launch copy' }],
  ['overlay with a theme word', { overlay: 'Settings menu (light theme)' }],
  ['overlay made only of content', { overlay: '#42' }],
  ['the app name as the area', { app_area: 'Acme', title: 'Acme', nav_selected: 'Settings' }],
  ['the app name inside a longer area', { app_area: 'Sign in to Acme', nav_selected: null }],
];

/** Control's map keys a project's observations with the project's name (map/engine.ts). */
const PROJECT_NAME = 'Acme';

describe('screen identity: agent and control agree', () => {
  it.each(CASES)('%s', (_name, patch) => {
    const d = raw(patch);
    const key = control.deriveIdentityKey(d, { appNames: [PROJECT_NAME] });
    const agentKey = identityKey(d, projectKeyContext(PROJECT_NAME));
    expect(agentKey).toEqual(key);
    expect(canonicalText(d, agentKey)).toBe(control.deriveCanonicalText(d, key));
  });

  it('keeps the overlay as described, so control can re-derive it later', () => {
    expect(raw({ overlay: 'Edit task: Write launch copy' }).overlay).toBe('Edit task: Write launch copy');
  });
});

describe('screen names: agent and control agree', () => {
  /** A describer that answers one raw description. */
  const describer = (d: ScreenDescription): VisionCaller => ({
    endpoint: { id: null, name: 'test' } as unknown as VisionCaller['endpoint'],
    call: async () => ({ text: JSON.stringify(d), reasoning: null, usage: { input: 1, output: 1 }, ms: 1, model: 'm' }),
  });

  it.each<[string, Partial<ScreenDescription>]>([
    ['a page', {}],
    ['plural kind with a theme word in the area', { app_area: 'Tasks (dark mode)', screen_kind: 'empty-state' }],
    ['an overlay with an id', { overlay: 'Edit WEB-1 dialog' }],
    ['the app name as the area', { app_area: 'Sample project', nav_selected: 'Settings', title: 'Sample project' }],
  ])('with control offline, the agent names %s the way the map would', async (_name, patch) => {
    const d = { ...CANNED_DESCRIPTION, ...patch } as ScreenDescription;
    const ctx = sessionContext();
    const steps = new StepRecorder(ctx);
    const observer = new Observer({ ctx, vision: describer(d), link: new FakeLink(), steps, controlFailed: () => 'offline' });
    const png = SCREENS.list;
    const seen = await observer.observe(steps.begin(null), { png, ref: imageRefFor(png, { masked: false }) }, 'look', null);
    expect(seen.location.screen_id).toBeNull();
    expect(seen.location.name).toBe(control.screenName(control.deriveIdentityKey(d, { appNames: [ctx.projectName] })));
  });
});

describe('areas: agent steering and the map agree', () => {
  it('the diversity brake holds in every area the map counts as the braked one', async () => {
    const link = {
      rpc: async () => ({
        shortlist_id: 's1',
        targets: [],
        brake: { area: 'sign in', share: 0.5 },
        free_exploration: { offered: false, reason: null },
      }),
    } as unknown as Pick<ControlLink, 'rpc'>;
    const loop = new SteeringLoop('job_1', link, () => {});
    await loop.shortlist(null);
    const here = (area: string) => ({ screenId: 'x', screenName: control.screenName({ area, kind: 'form', overlay: null }) });
    expect(loop.inBrakedArea(here('login'))).toBe(true);
    expect(loop.inBrakedArea(here('Sign-in'))).toBe(true);
    expect(loop.inBrakedArea(here('sign up'))).toBe(false);
  });
});
