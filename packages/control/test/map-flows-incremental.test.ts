import { describe, expect, it } from 'vitest';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';
import { countSqlAsync } from './helpers/sql-count.js';

/** The fixture run, ingested step by step as agents report it. */
async function fixtureProject() {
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
  return { env, steps };
}

describe('flows', () => {
  it('an act step regroups only its own screen sequence: rows read do not grow with the project', async () => {
    const { env, steps } = await fixtureProject();
    // An act step on a flow's screen sequence, with a later step in its session.
    const flowStep = (
      env.db
        .prepare(
          `SELECT e.step_id FROM step_edges e JOIN flows f ON f.screen_ids_json = json_extract(e.path_json, '$.screens')
             JOIN steps s ON s.id = e.step_id
            WHERE EXISTS (SELECT 1 FROM steps n WHERE n.session_id = s.session_id AND n.seq > s.seq) LIMIT 1`,
        )
        .get() as { step_id: string }
    ).step_id;
    const target = steps.find((s) => s.id === flowStep)!;
    const flowsBefore = env.db.prepare('SELECT * FROM flows ORDER BY id').all();
    const small = await countSqlAsync(env.db, () => env.engine.onStep(target));

    // 2000 more multi-screen act edges on other screen sequences (as from a long history).
    const proto = env.db.prepare('SELECT * FROM steps WHERE id = ?').get(flowStep) as Record<string, unknown>;
    const cols = Object.keys(proto);
    const insStep = env.db.prepare(`INSERT INTO steps (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`);
    const edge = env.db.prepare('SELECT * FROM step_edges WHERE step_id = ?').get(flowStep) as Record<string, unknown>;
    const ecols = Object.keys(edge);
    const insEdge = env.db.prepare(`INSERT INTO step_edges (${ecols.join(', ')}) VALUES (${ecols.map((c) => `@${c}`).join(', ')})`);
    env.db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        const id = `stp_hist${i}`;
        insStep.run({ ...proto, id, seq: 100_000 + i });
        insEdge.run({
          ...edge,
          step_id: id,
          from_screen_id: `scr_h${i}`,
          to_screen_id: `scr_k${i}`,
          action: `open item ${i}`,
          path_json: JSON.stringify({ screens: [`scr_h${i}`, `scr_k${i}`], kinds: ['tap', 'type'] }),
        });
      }
    })();
    const big = await countSqlAsync(env.db, () => env.engine.onStep(target));
    expect(big.rows).toBe(small.rows);
    expect(env.db.prepare('SELECT * FROM flows ORDER BY id').all()).toEqual(flowsBefore);
  });

  it('finds one screen sequence through indexes', async () => {
    const { env } = await fixtureProject();
    const plan = (sql: string) =>
      (env.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('prj_taskboard', '["a","b"]') as { detail: string }[])
        .map((r) => r.detail)
        .join('\n');
    expect(plan("SELECT step_id FROM step_edges e WHERE e.project_id = ? AND json_extract(e.path_json, '$.screens') = ?")).toMatch(
      /USING INDEX step_edges_screens/,
    );
    expect(plan('SELECT rowid, * FROM flows WHERE project_id = ? AND screen_ids_json = ?')).toMatch(/USING INDEX flows_screens/);
  });
});
