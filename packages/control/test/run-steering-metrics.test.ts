// Run steering metrics at scale: a constant number of statements whatever the number of jobs, indexed lookups, the
// same values as computing each job on its own, and a short per-run cache for the dashboard's refetches.
import type { Job } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mergeAreas } from '../src/steering/frontier.js';
import { all, one, type RowOf, upsert } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { countSql } from './helpers/sql-count.js';

const RUN = 'run_tb0003';
let t: ReturnType<typeof testControl>;
let clock: ManualClock;

beforeEach(async () => {
  clock = new ManualClock();
  t = testControl({ clock });
  const { seedFixtures } = await import('../src/seed.js');
  await seedFixtures(t.ctl, fixtures());
});
afterEach(() => t.close());

/** Copy every job of the run `n` times, with its sessions, observations (and their screens) and steps. */
function cloneJobs(n: number) {
  const db = t.ctl.db;
  const jobs = all<RowOf<'jobs'>>(db, 'SELECT * FROM jobs WHERE run_id = ?', RUN);
  db.transaction(() => {
    for (let k = 0; k < n; k++) {
      for (const j of jobs) {
        const jid = `${j.id}x${k}`;
        upsert(db, 'jobs', { ...j, id: jid });
        for (const s of all<RowOf<'sessions'>>(db, 'SELECT * FROM sessions WHERE job_id = ?', j.id)) {
          const sid = `${s.id}x${k}`;
          upsert(db, 'sessions', { ...s, id: sid, job_id: jid });
          const obsIds = new Map<string, string>();
          for (const o of all<RowOf<'observations'>>(db, 'SELECT * FROM observations WHERE session_id = ?', s.id)) {
            const oid = `${o.id}x${k}`;
            obsIds.set(o.id, oid);
            const { rowid: _r, ...rest } = o;
            upsert(db, 'observations', { ...rest, id: oid, session_id: sid });
            const m = one<RowOf<'screen_members'>>(db, 'SELECT * FROM screen_members WHERE observation_id = ?', o.id);
            if (m) upsert(db, 'screen_members', { ...m, observation_id: oid });
          }
          for (const st of all<RowOf<'steps'>>(db, 'SELECT * FROM steps WHERE session_id = ?', s.id)) {
            const ids = (JSON.parse(st.observation_ids_json) as string[]).map((x) => obsIds.get(x) ?? x);
            upsert(db, 'steps', { ...st, id: `${st.id}x${k}`, job_id: jid, session_id: sid, observation_ids_json: JSON.stringify(ids) });
          }
        }
      }
    }
  })();
}

/** The metrics computed the straightforward way, one job at a time (the reference for the grouped queries). */
function reference(runId: string) {
  const db = t.ctl.db;
  const steering = t.ctl.memory.steering;
  const jobIds = all<{ id: string }>(db, 'SELECT id FROM jobs WHERE run_id = ? ORDER BY id', runId).map((r) => r.id);
  const visitedIn = (ids: string[]) =>
    ids.length === 0
      ? 0
      : one<{ n: number }>(
          db,
          `SELECT COUNT(DISTINCT m.screen_id) AS n FROM observations o JOIN sessions s ON s.id = o.session_id
             JOIN screen_members m ON m.observation_id = o.id WHERE s.job_id IN (${ids.map(() => '?').join(',')})`,
          ...ids,
        )!.n;
  const shares = (m: Map<string, number>) => {
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    return [...m.entries()]
      .map(([area, n]) => ({ area, steps: n, share: total > 0 ? n / total : 0 }))
      .sort((a, b) => b.steps - a.steps || a.area.localeCompare(b.area));
  };
  const stepsOf = (id: string) => one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM steps WHERE job_id = ?', id)!.n;
  return {
    steps: jobIds.reduce((a, id) => a + stepsOf(id), 0),
    visited: visitedIn(jobIds),
    area_shares: shares(steering.areaSteps(jobIds)),
    per_agent: jobIds.map((id) => {
      const s = shares(steering.areaSteps([id]));
      return {
        job_id: id,
        steps: stepsOf(id),
        screens_visited: visitedIn([id]),
        largest_area: s[0] ? { area: s[0].area, share: s[0].share } : null,
      };
    }),
  };
}

describe('run steering metrics at scale', () => {
  it('runs the same number of statements for 3 jobs and for 63 jobs', () => {
    const steering = t.ctl.memory.steering;
    const small = countSql(t.ctl.db, () => steering.runMetrics(RUN));
    expect(small.result.per_agent).toHaveLength(2);
    cloneJobs(30);
    clock.advance(60_000);
    const big = countSql(t.ctl.db, () => steering.runMetrics(RUN));
    expect(big.result.per_agent).toHaveLength(62);
    expect(big.statements.length).toBe(small.statements.length);
    expect(big.statements.length).toBeLessThanOrEqual(12);
  });

  it('gives the same values as computing each job on its own', () => {
    // A third job with no steps, and a merged area name, keep the edge cases in.
    const b = fixtures().jobs.find((j) => j.id === 'job_run3b')!;
    t.ctl.store.putJob({ ...b, id: 'job_run3c' } as Job);
    cloneJobs(3);
    const m = t.ctl.memory.steering.runMetrics(RUN);
    const ref = reference(RUN);
    expect(m.steps).toBe(ref.steps);
    expect(m.steps).toBeGreaterThan(0);
    expect(m.coverage.screens_visited).toBe(ref.visited);
    expect(m.area_shares).toEqual(ref.area_shares);
    expect(m.per_agent).toEqual(ref.per_agent);
    expect(mergeAreas(new Map()).size).toBe(0);
  });

  it('looks observations up by session through an index', () => {
    const plan = all<{ detail: string }>(
      t.ctl.db,
      `EXPLAIN QUERY PLAN SELECT COUNT(DISTINCT m.screen_id) FROM jobs j JOIN sessions s ON s.job_id = j.id
         JOIN observations o ON o.session_id = s.id JOIN screen_members m ON m.observation_id = o.id WHERE j.run_id = ?`,
      RUN,
    ).map((r) => r.detail);
    expect(plan.join('\n')).toMatch(/observations_session/);
    expect(plan.some((d) => /^SCAN (m|o)\b/.test(d))).toBe(false);
  });

  it('serves GET /runs/{id} from a per-run cache for a few seconds', async () => {
    const first = await t.call('GET', `/api/v1/runs/${RUN}`);
    expect(first.status).toBe(200);
    const again = countSql(t.ctl.db, () => t.ctl.memory.steering.runMetrics(RUN));
    expect(again.statements).toEqual([]);
    expect(again.result).toEqual(first.body.run.steering);
    clock.advance(5_000);
    const later = countSql(t.ctl.db, () => t.ctl.memory.steering.runMetrics(RUN));
    expect(later.statements.length).toBeGreaterThan(0);
    expect(later.result.computed_at).not.toBe(first.body.run.steering.computed_at);
  });
});
