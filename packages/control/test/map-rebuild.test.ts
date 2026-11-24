import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/migrate.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';

/** Derived tables without derivation ids / vector rowids (those differ by design between runs). */
function derivedSnapshot(db: Db) {
  const q = (sql: string) => db.prepare(sql).all() as Record<string, unknown>[];
  const strip = (rows: Record<string, unknown>[]) => rows.map(({ derivation_id: _d, rowid: _r, ...rest }) => rest);
  return {
    screens: strip(q('SELECT * FROM screens ORDER BY id')),
    canonicals: strip(q('SELECT * FROM screen_canonicals ORDER BY observation_id')),
    members: strip(q('SELECT * FROM screen_members ORDER BY observation_id')),
    pairs: strip(q('SELECT * FROM uncertain_pairs ORDER BY id')),
    edges: strip(q('SELECT * FROM step_edges ORDER BY step_id')),
    transitions: strip(q('SELECT * FROM transitions ORDER BY id')),
    flows: strip(q('SELECT * FROM flows ORDER BY id')),
  };
}

describe('derived map', () => {
  it('full rebuild equals the incremental result on the fixture run data', async () => {
    const env = mapEnv();
    seedParents(env);
    const b = fixtures();
    const obsByStep = new Map<string, typeof b.observations>();
    for (const o of b.observations) obsByStep.set(o.step_id, [...(obsByStep.get(o.step_id) ?? []), o]);
    const steps = [...b.steps].sort((x, y) => x.started_at.localeCompare(y.started_at) || x.id.localeCompare(y.id));
    for (const s of steps) {
      for (const o of obsByStep.get(s.id) ?? []) await env.engine.ingestObservation(o);
      env.store.putStep(s);
      await env.engine.onStep(s);
    }
    const incremental = derivedSnapshot(env.db);
    expect(incremental.screens.length).toBeGreaterThan(5);
    expect(incremental.members).toHaveLength(b.observations.length);
    expect(incremental.transitions.length).toBeGreaterThan(5);
    expect(incremental.flows.length).toBeGreaterThan(0);

    const before = env.engine.mapVersion(b.project.id);
    const drv = await env.engine.rebuild(b.project.id, 'manual');
    expect(drv.map_version).toBe(before + 1);
    expect(derivedSnapshot(env.db)).toEqual(incremental);
  });
});
