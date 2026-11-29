// Regression: the board filtered to another project (reached via Projects › Detail) is the same screen as the board,
// not "Board › Dashboard (2)". Its heading is the project's name, which pulls the embedding below the grey-zone floor;
// the layout key (structure without title or content) keeps it on the board. Plus the one-time merge for old maps.
import { projectKeyContext, type ScreenDescription, type ScreenObservation } from '@roverqa/shared';
import { describe, expect, it, vi } from 'vitest';
import { normalise, TableEmbedder } from '../src/embedder/index.js';
import { MapEngine } from '../src/map/engine.js';
import { MatchState } from '../src/map/state.js';
import { deriveCanonicalText, deriveIdentityKey, deriveLayoutKey, layoutVariant } from '../src/memory/identity.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';

/** No project name: nothing in the area is the app's own name. */
const NO_APP = projectKeyContext(null);

const DIMS = 384;
function vec(c: number, axis = 1): Float32Array {
  const v = new Float32Array(DIMS);
  v[0] = c;
  v[axis] = Math.sqrt(1 - c * c);
  return normalise(v);
}

/** The sample app's board, as the describer sees it; the heading is the selected project's name. */
const board = (title: string): ScreenDescription => ({
  ...fixtures().observations[1]!.description,
  app_area: 'Board',
  screen_kind: 'dashboard',
  title,
  nav_selected: 'Board',
  overlay: null,
  regions: ['header', 'left sidebar', 'column todo', 'column doing', 'column done'],
  primary_controls: ['New task', 'Filter'],
  elements: [
    { label: 'New task', type: 'button', region: 'header', confidence: 'high', occluded: false },
    { label: 'Project', type: 'select', region: 'header', confidence: 'high', occluded: false },
  ],
  counters: [],
});

/** Settings tabs: same regions and controls, but the title is a visible tab's label, so it names the screen. */
const settings = (tab: string): ScreenDescription => ({
  ...board(tab),
  app_area: 'Settings',
  screen_kind: 'settings',
  nav_selected: 'Settings',
  regions: ['header', 'left sidebar', 'tabs', 'form'],
  primary_controls: ['Profile', 'Labels', 'Save'],
  elements: [
    { label: 'Profile', type: 'tab', region: 'tabs', confidence: 'high', occluded: false },
    { label: 'Labels', type: 'tab', region: 'tabs', confidence: 'high', occluded: false },
  ],
});

function setup() {
  const env = mapEnv();
  seedParents(env);
  const table = new Map<string, Float32Array>();
  const engine = new MapEngine({
    db: env.db,
    embedder: new TableEmbedder(table),
    clock: env.clock,
    bus: env.bus,
    embedderConfig: () => env.cfg,
  });
  const base = fixtures().observations[0]!;
  let n = 0;
  const obs = (description: ScreenDescription, v: Float32Array): ScreenObservation => {
    n++;
    const key = deriveIdentityKey(description, NO_APP);
    const text = deriveCanonicalText(description, key);
    table.set(text, v);
    return {
      ...base,
      id: `obs_l${n}`,
      session_id: 'ses_run1a1',
      step_id: `stp_l${n}`,
      captured_at: `2026-11-24T10:00:${String(n).padStart(2, '0')}.000Z`,
      description,
      identity_key: key,
      canonical_text: text,
    };
  };
  const screenNames = () => (env.db.prepare('SELECT name FROM screens ORDER BY rowid').all() as { name: string }[]).map((r) => r.name);
  return { env, engine, obs, screenNames };
}

describe('layout key: filtered and query variants are one screen', () => {
  it('layout key ignores the title and content, and refuses titles that name a tab', () => {
    const a = board('Website redesign');
    const b = board('Mobile app');
    const key = deriveIdentityKey(a, NO_APP);
    expect(deriveLayoutKey(a, key)).not.toBeNull();
    expect(deriveLayoutKey(a, key)).toBe(deriveLayoutKey({ ...b, counters: ['12 tasks'] }, deriveIdentityKey(b, NO_APP)));
    // The nav item as title ("Board" on the board) is the area, still a layout.
    expect(deriveLayoutKey(board('Board'), key)).toBe(deriveLayoutKey(a, key));
    // Another region set is another layout.
    expect(deriveLayoutKey({ ...a, regions: ['header', 'left sidebar', 'main list'] }, key)).not.toBe(deriveLayoutKey(a, key));
    // Title = a tab label: the title names the screen, no layout key.
    expect(deriveLayoutKey(settings('Profile'), deriveIdentityKey(settings('Profile'), NO_APP))).toBeNull();
    // Too thin to vouch for identity.
    expect(deriveLayoutKey({ ...a, primary_controls: [], elements: [] }, key)).toBeNull();
    expect(layoutVariant(a, board('Board'))).toBe('Website redesign');
    expect(layoutVariant(board('board'), board('Board'))).toBeNull();
  });

  it('the board filtered to another project joins the board instead of becoming "Board › Dashboard (2)"', async () => {
    const { engine, obs, screenNames } = setup();
    const first = await engine.ingestObservation(obs(board('Website redesign'), vec(1)));
    // Reached via Projects › Detail: heading is the other project's name, embedding far below the grey-zone floor.
    const filtered = await engine.ingestObservation(obs(board('Mobile app'), vec(0.9)));
    expect(filtered.outcome).toBe('matched');
    expect(filtered.screen!.screen_id).toBe(first.screen!.screen_id);
    expect(screenNames()).toEqual(['Board › Dashboard']);
  });

  it('keeps the grey zone and real splits: tabs named by the title, thin descriptions', async () => {
    const { engine, obs, screenNames } = setup();
    await engine.ingestObservation(obs(settings('Profile'), vec(1)));
    const labels = await engine.ingestObservation(obs(settings('Labels'), vec(0.9)));
    expect(labels.outcome).toBe('new');
    // Without a layout key the grey zone still asks vision.
    const thin = { ...board('Website redesign'), primary_controls: [], elements: [] };
    await engine.ingestObservation(obs(thin, vec(1, 3)));
    const grey = await engine.ingestObservation(obs({ ...thin, title: 'Mobile app' }, vec(0.975, 3)));
    expect(grey.outcome).toBe('grey_zone');
    expect(screenNames()).toEqual(['Settings › Settings', 'Settings › Settings (2)', 'Board › Dashboard']);
  });

  it('rebuild equals the incremental path', async () => {
    const { env, engine, obs } = setup();
    await engine.ingestObservation(obs(board('Website redesign'), vec(1)));
    await engine.ingestObservation(obs(board('Mobile app'), vec(0.9)));
    const before = env.db.prepare('SELECT observation_id, screen_id, method FROM screen_members ORDER BY observation_id').all();
    await engine.rebuild(fixtures().project.id);
    expect(env.db.prepare('SELECT observation_id, screen_id, method FROM screen_members ORDER BY observation_id').all()).toEqual(before);
  });

  it('one-time merge: an old split map gets one merge correction, once', async () => {
    const { env, engine, obs, screenNames } = setup();
    // An old map, built before the layout rule.
    const spy = vi.spyOn(MatchState.prototype, 'layoutMatch').mockReturnValue(undefined);
    await engine.ingestObservation(obs(board('Website redesign'), vec(1)));
    await engine.ingestObservation(obs(board('Mobile app'), vec(0.9)));
    expect(screenNames()).toEqual(['Board › Dashboard', 'Board › Dashboard (2)']);
    spy.mockRestore();
    engine.invalidate();

    expect(await engine.mergeLayoutVariants()).toEqual([{ project_id: fixtures().project.id, merged: 1 }]);
    expect(screenNames()).toEqual(['Board › Dashboard']);
    const c = env.db.prepare('SELECT kind, created_by FROM corrections').all();
    expect(c).toEqual([{ kind: 'merge', created_by: 'system:layout-merge' }]);
    // Done once: a second start does nothing, even if the user splits the screens again later.
    expect(await engine.mergeLayoutVariants()).toEqual([]);
  });
});
