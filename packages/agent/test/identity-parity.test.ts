// One screen identity: the agent's identity key and canonical text equal control's for the same raw description, and
// the agent sends the description as described (control re-derives from the stored text). Decision M2, identity v3.
import type { IdentityKey, ScreenDescription } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { canonicalText, identityKey, parseDescription, projectKeyContext } from '../src/vision/describe.js';

/** Control's identity functions. Loaded by path: the agent package does not depend on control. */
interface ControlIdentity {
  deriveIdentityKey(d: ScreenDescription, ctx: { appNames: readonly string[] }): IdentityKey;
  deriveCanonicalText(d: ScreenDescription, key: IdentityKey): string;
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
