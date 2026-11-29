import { describe, expect, it } from 'vitest';
import type { Db } from '../src/db/migrate.js';
import { K1, K2, matchSetup, vec } from './helpers/match-env.js';
import { countSqlAsync } from './helpers/sql-count.js';

/** The statement a full rebuild starts its writes with (`clearDerived`). */
const FULL_REBUILD = /DELETE FROM screen_members WHERE observation_id IN/;

function derived(db: Db) {
  const q = (sql: string) => (db.prepare(sql).all() as Record<string, unknown>[]).map(({ derivation_id: _d, ...rest }) => rest);
  return {
    screens: q('SELECT * FROM screens ORDER BY id'),
    members: q('SELECT * FROM screen_members ORDER BY observation_id'),
    pairs: q('SELECT * FROM uncertain_pairs ORDER BY id'),
  };
}

const reasons = (db: Db) =>
  (db.prepare('SELECT reason FROM derivations ORDER BY map_version').all() as { reason: string }[]).map((r) => r.reason);

describe('grey-zone answers', () => {
  it('apply in place without a full replay; one deferred rebuild settles the observations after it', async () => {
    const { env, engine, obs } = matchSetup({ deferredRebuildMs: 20 });
    const A = (await engine.ingestObservation(obs(K1, vec(1)))).screen!.screen_id;
    expect((await engine.ingestObservation(obs(K1, vec(0.978, 2)))).outcome).toBe('grey_zone'); // obs_m2
    // Observations stored before the answer arrives (another agent, another screen).
    for (let i = 0; i < 3; i++) await engine.ingestObservation(obs(K2, vec(0.2, 5)));

    // "None of these": a new screen at once, without replaying the project.
    const c = await countSqlAsync(env.db, () => engine.resolveGreyZone('obs_m2', null));
    expect(c.result.is_new).toBe(true);
    expect(c.result.screen_id).not.toBe(A);
    expect(c.statements.filter((s) => FULL_REBUILD.test(s))).toEqual([]);
    expect(engine.identifyResult('obs_m2').screen!.screen_id).toBe(c.result.screen_id);
    expect(
      env.db.prepare('SELECT assigned_screen_id, candidate_screen_id FROM uncertain_pairs WHERE observation_id = ?').get('obs_m2'),
    ).toEqual({
      assigned_screen_id: c.result.screen_id,
      candidate_screen_id: A,
    });
    // A's stats lost the observation, the new screen has it.
    const count = (id: string) => (env.db.prepare('SELECT observation_count AS n FROM screens WHERE id = ?').get(id) as { n: number }).n;
    expect([count(A), count(c.result.screen_id)]).toEqual([1, 1]);

    // A second answer before the deferred rebuild ran: still one rebuild.
    await engine.ingestObservation(obs(K1, vec(0.977, 3))); // obs_m6
    await engine.ingestObservation(obs(K2, vec(0.2, 5)));
    await engine.resolveGreyZone('obs_m6', null);
    expect(engine.rebuildPending('prj_taskboard')).toBe(true);
    const inPlace = derived(env.db);
    const before = reasons(env.db).length;
    await new Promise((r) => setTimeout(r, 60));
    expect(engine.rebuildPending('prj_taskboard')).toBe(false);
    expect(reasons(env.db).length).toBe(before + 1);
    // Nothing after these answers depended on them, so the replay agrees with the in-place result.
    expect(derived(env.db)).toEqual(inPlace);
  });

  it('a grey-zone answer for the newest observation needs no rebuild at all', async () => {
    const { engine, obs } = matchSetup({ deferredRebuildMs: 20 });
    await engine.ingestObservation(obs(K1, vec(1)));
    await engine.ingestObservation(obs(K1, vec(0.978, 2)));
    await engine.resolveGreyZone('obs_m2', null);
    expect(engine.rebuildPending('prj_taskboard')).toBe(false);
  });

  it('rebuild requests coalesce: one running, one queued that every later request joins', async () => {
    const { env, engine, obs } = matchSetup();
    await engine.ingestObservation(obs(K1, vec(1)));
    const before = reasons(env.db).length;
    const p = [
      engine.rebuild('prj_taskboard'),
      engine.rebuild('prj_taskboard'),
      engine.rebuild('prj_taskboard'),
      engine.rebuild('prj_taskboard'),
    ];
    expect(p[2]).toBe(p[1]);
    expect(p[3]).toBe(p[1]);
    const drvs = await Promise.all(p);
    expect(reasons(env.db).length).toBe(before + 2);
    expect(drvs[1]!.map_version).toBeGreaterThan(drvs[0]!.map_version);
    // Once they are done, a new request starts a new rebuild.
    await engine.rebuild('prj_taskboard');
    expect(reasons(env.db).length).toBe(before + 3);
  });
});
