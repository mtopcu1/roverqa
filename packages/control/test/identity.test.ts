// Spec §22 map fixes: identity keys exclude theme, scroll position and content values, and old data re-derives.
import { projectKeyContext, type ScreenObservation } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/migrate.js';
import { sameKey } from '../src/map/state.js';
import { deriveIdentityKey, normaliseArea, normaliseOverlay, stripContent } from '../src/memory/identity.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';

/** No project name: nothing in the area is the app's own name. */
const NO_APP = projectKeyContext(null);

function derivedSnapshot(db: Db) {
  const q = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
  const strip = (rows: Record<string, unknown>[]) => rows.map(({ derivation_id: _d, rowid: _r, ...rest }) => rest);
  return {
    screens: strip(q('SELECT * FROM screens ORDER BY id')),
    members: strip(q('SELECT * FROM screen_members ORDER BY observation_id')),
    pairs: strip(q('SELECT * FROM uncertain_pairs ORDER BY id')),
    edges: strip(q('SELECT * FROM step_edges ORDER BY step_id')),
    transitions: strip(q('SELECT * FROM transitions ORDER BY id')),
    flows: strip(q('SELECT * FROM flows ORDER BY id')),
  };
}

/** What an old agent sent: the raw names lowercased (the pre-§22 normaliser). */
const oldNorm = (v: string | null) => (v == null ? null : v.toLowerCase().replace(/\s+/g, ' ').trim());

/** The fixture observations as a describer that leaks theme, ids and titles would have described them. */
function dirty(list: ScreenObservation[], appName: string): ScreenObservation[] {
  return list.map((o, i) => {
    const d = { ...o.description };
    if (d.overlay === 'edit task') d.overlay = `Edit task: "Write launch copy" WEB-${i}`;
    else if (d.overlay) d.overlay = `${d.overlay} #${i}`;
    if (i % 3 === 0 && d.nav_selected) d.app_area = appName;
    else if (i % 3 === 1) d.app_area = `${d.app_area} (dark mode)`;
    return {
      ...o,
      description: d,
      identity_key: { area: oldNorm(d.app_area)!, kind: d.screen_kind, overlay: oldNorm(d.overlay) },
      canonical_text: `stale ${o.canonical_text} ${i}`,
    };
  });
}

async function ingestAll(env: ReturnType<typeof mapEnv>, observations: ScreenObservation[]) {
  const b = fixtures();
  const byStep = new Map<string, ScreenObservation[]>();
  for (const o of observations) byStep.set(o.step_id, [...(byStep.get(o.step_id) ?? []), o]);
  const steps = [...b.steps].sort((x, y) => x.started_at.localeCompare(y.started_at) || x.id.localeCompare(y.id));
  for (const s of steps) {
    for (const o of byStep.get(s.id) ?? []) await env.engine.ingestObservation(o);
    env.store.putStep(s);
    await env.engine.onStep(s);
  }
}

describe('identity keys v2 (spec §22)', () => {
  it('strips theme words, ids, numbers and record titles', () => {
    expect(stripContent('Tasks (dark mode)')).toBe('tasks');
    expect(stripContent('Light theme Settings')).toBe('settings');
    expect(normaliseOverlay('Edit WEB-1')).toBe('edit');
    expect(normaliseOverlay('Edit task: Write launch copy')).toBe('edit task');
    expect(normaliseOverlay("Delete task 'Audit site navigation v2'?")).toBe('delete task');
    expect(normaliseOverlay('The New Task dialog')).toBe('new task');
    expect(normaliseOverlay('Dialog')).toBe('dialog');
    expect(normaliseOverlay('#42')).toBe('overlay');
    expect(normaliseOverlay(null)).toBeNull();
  });

  it('never uses the app name as the area when the nav or title says more', () => {
    const d = { app_area: 'Sample App', nav_selected: 'Members', title: 'Members' };
    expect(normaliseArea(d, { appNames: ['Sample App'] })).toBe('members');
    expect(normaliseArea({ ...d, nav_selected: null }, { appNames: ['sample app'] })).toBe('members');
    expect(normaliseArea({ app_area: 'App', nav_selected: null, title: null }, NO_APP)).toBe('app');
    // The app's brand without the project name's suffix still counts as the app name.
    expect(normaliseArea({ app_area: 'Sample', nav_selected: 'Board', title: null }, { appNames: ['Sample App staging'] })).toBe('board');
    expect(normaliseArea({ app_area: 'Board', nav_selected: null, title: null }, { appNames: ['Sample App staging'] })).toBe('board');
    expect(normaliseArea({ app_area: 'Sample App', nav_selected: 'Board', title: null }, { appNames: ['SampleApp demo'] })).toBe('board');
    expect(normaliseArea({ app_area: 'Auth Screen', nav_selected: null, title: null }, NO_APP)).toBe('auth');
    expect(normaliseArea({ app_area: 'Members Section', nav_selected: null, title: null }, NO_APP)).toBe('members');
    expect(normaliseArea({ app_area: 'Tasks List', nav_selected: null, title: null }, NO_APP)).toBe('tasks');
    expect(normaliseArea({ app_area: 'Dashboard', nav_selected: null, title: null }, NO_APP)).toBe('dashboard');
  });

  it('scroll position is not part of the key', () => {
    const o = fixtures().observations[0]!;
    expect(deriveIdentityKey(o.description, NO_APP)).toEqual(
      deriveIdentityKey({ ...o.description, more_content: { below: false, right: false } }, NO_APP),
    );
  });

  it('dirty descriptions ingest to the same map as clean ones', async () => {
    const b = fixtures();
    const clean = mapEnv();
    seedParents(clean);
    await ingestAll(clean, b.observations);
    const leaky = mapEnv();
    seedParents(leaky);
    await ingestAll(leaky, dirty(b.observations, b.project.name));
    expect(derivedSnapshot(leaky.db)).toEqual(derivedSnapshot(clean.db));
  }, 60_000);

  it('old data re-derives: upgradeIdentity on stale keys equals a fresh incremental ingest', async () => {
    const b = fixtures();
    const obs = dirty(b.observations, b.project.name);
    const fresh = mapEnv();
    seedParents(fresh);
    await ingestAll(fresh, obs);

    // Old data: stored with the agent's stale keys and canonical text (key_version 0, as before migration 0003).
    const old = mapEnv();
    seedParents(old);
    await old.engine.importObservations(obs);
    for (const s of [...b.steps].sort((x, y) => x.started_at.localeCompare(y.started_at) || x.id.localeCompare(y.id))) old.store.putStep(s);
    const stale = old.db.prepare('SELECT COUNT(DISTINCT key_area || key_overlay) AS n FROM observations').get() as { n: number };
    const cleanKeys = new Set(b.observations.map((o) => `${o.identity_key.area}${o.identity_key.overlay}`)).size;
    expect(stale.n).toBeGreaterThan(cleanKeys);

    const upgraded = await old.engine.upgradeIdentity();
    expect(upgraded).toHaveLength(1);
    expect(upgraded[0]!.changed).toBe(obs.length);
    expect(derivedSnapshot(old.db)).toEqual(derivedSnapshot(fresh.db));
    expect(await old.engine.upgradeIdentity()).toEqual([]);
  }, 60_000);
});

/** The overlay as agents before the shared identity module stored it: pre-normalised on the agent. */
function oldAgentOverlay(overlay: string): string {
  const s = overlay
    .replace(/["'“”‘’][^"'“”‘’]*["'“”‘’]/g, ' ')
    .replace(/[:—–-]\s.*$/, ' ')
    .split(/\s+/)
    .filter((w) => w && !/\d/.test(w) && !/^#/.test(w))
    .join(' ')
    .trim();
  return s === '' ? overlay.trim() : s;
}

describe('stored descriptions from older agents', () => {
  // Older agents sent the overlay pre-normalised; agents now send it as described. The map must treat both as the
  // same screen (`sameKey`), so stored data needs no re-derivation or migration for the change.
  it.each([
    'Edit WEB-1',
    'Delete "Launch copy" confirmation',
    'New task dialog',
    'Edit task: Write launch copy',
    'Task — WEB-12',
    'Settings menu (light theme)',
    '#42',
    'Filter panel (3 active)',
    'Rename label “Bug” – confirm',
  ])('%s', (raw) => {
    const desc = (overlay: string) => ({ ...fixtures().observations[0]!.description, overlay });
    expect(sameKey(deriveIdentityKey(desc(oldAgentOverlay(raw)), NO_APP), deriveIdentityKey(desc(raw), NO_APP))).toBe(true);
  });
});
