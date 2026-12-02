// Element candidates and changed screens at scale: a shortlist or brief reads only the observations and outcomes added
// since the last one, however large the project's history, and the cached result always equals a fresh computation
// (after new observations, new outcomes, a map rebuild and an invalidation).
import type { ElementOutcome } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Steering } from '../src/steering/steering.js';
import { all, one, type RowOf, upsert } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { countSql } from './helpers/sql-count.js';

let t: ReturnType<typeof testControl>;
let clock: ManualClock;

beforeEach(async () => {
  clock = new ManualClock();
  t = testControl({ clock });
  const { seedFixtures } = await import('../src/seed.js');
  await seedFixtures(t.ctl, fixtures());
});
afterEach(() => t.close());

const project = () => fixtures().project.id;
const steering = () => t.ctl.memory.steering;
/** A Steering with nothing cached: the reference every cached answer must equal. */
const fresh = () => new Steering(t.ctl.db, clock, t.ctl.map, t.ctl.settings);
const observationCount = () => one<{ n: number }>(t.ctl.db, 'SELECT COUNT(*) AS n FROM observations')!.n;

/** Copy every observation that has a screen `n` times (same session, same screen), as a long history would. */
function growObservations(n: number, tag = 'g') {
  const db = t.ctl.db;
  const rows = all<RowOf<'observations'> & { m_screen: string; m_method: string; m_sim: number | null; m_drv: string }>(
    db,
    'SELECT o.*, m.screen_id AS m_screen, m.method AS m_method, m.similarity AS m_sim, m.derivation_id AS m_drv FROM observations o JOIN screen_members m ON m.observation_id = o.id',
  );
  db.transaction(() => {
    for (let k = 0; k < n; k++) {
      for (const r of rows) {
        const { rowid: _rowid, m_screen, m_method, m_sim, m_drv, ...o } = r;
        const id = `${o.id}${tag}${k}`;
        upsert(db, 'observations', { ...o, id });
        upsert(db, 'screen_members', {
          observation_id: id,
          screen_id: m_screen,
          method: m_method,
          similarity: m_sim,
          derivation_id: m_drv,
        });
      }
    }
  })();
}

function outcome(
  id: string,
  observationId: string,
  el: { label: string; type: string; region: string | null },
  out: string,
): ElementOutcome {
  return {
    id,
    project_id: project(),
    job_id: 'job_run3a',
    session_id: 'ses_run3a1',
    step_id: null,
    screen_id: null,
    observation_id: observationId,
    element: el as ElementOutcome['element'],
    probe: 'act',
    outcome: out as ElementOutcome['outcome'],
    to_screen_id: null,
    to_observation_id: null,
    confidence_after: null,
    at: '2026-11-24T12:00:00.000Z',
  };
}

function expectSameAsFresh() {
  const ref = fresh();
  expect(steering().elements(project())).toEqual(ref.elements(project()));
  for (const build of ['b1', 'b2', null]) {
    expect([...steering().changedScreens(project(), build)].sort()).toEqual([...ref.changedScreens(project(), build)].sort());
  }
}

describe('element candidates at scale', () => {
  it('a warm assignment reads only what changed, not every observation', () => {
    growObservations(20);
    const total = observationCount();
    expect(total).toBeGreaterThan(1000);
    const first = steering().assign({ job_id: 'job_run3a', screen_id: null, executed: null });
    const warm = countSql(t.ctl.db, () => steering().assign({ job_id: 'job_run3a', screen_id: null, executed: first.pick_id }));
    expect(warm.result.target).not.toBeNull();
    expect(warm.rows).toBeLessThan(total / 10);
    // The brief the next session gets reads the same cache.
    const brief = countSql(t.ctl.db, () => steering().brief('job_run3a'));
    expect(brief.rows).toBeLessThan(total / 10);
    // New observations cost their own rows, not another full pass.
    const before = observationCount();
    growObservations(1, 'h');
    const added = observationCount() - before;
    const after = countSql(t.ctl.db, () => steering().elements(project()));
    expect(after.rows).toBeLessThan(added + 50);
    // Every statement that reads observations stays on an index or the rowid range: no full scan.
    for (const sql of new Set([...warm.statements, ...after.statements].filter((q) => /\bobservations\b/.test(q)))) {
      const params = (sql.match(/\?/g) ?? []).map(() => 'x');
      const plan = all<{ detail: string }>(t.ctl.db, `EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);
      expect(
        plan.filter((d) => /^SCAN (o|observations)\b/.test(d)),
        sql,
      ).toEqual([]);
    }
  });

  it('equals a fresh computation after new observations, outcomes, a rebuild and an invalidation', async () => {
    expectSameAsFresh();
    const byScreen = steering().elements(project());
    const [sid, els] = [...byScreen.entries()].find(([, l]) => l.length >= 2)!;
    const obs = one<{ observation_id: string }>(t.ctl.db, 'SELECT observation_id FROM screen_members WHERE screen_id = ? LIMIT 1', sid)!;
    steering().recordOutcome(outcome('elo_c1', obs.observation_id, els[0]!, 'inert'));
    expectSameAsFresh();
    growObservations(1);
    steering().recordOutcome(outcome('elo_c2', `${obs.observation_id}g0`, els[1]!, 'local'));
    expectSameAsFresh();
    expect(
      steering()
        .elements(project())
        .get(sid)!
        .find((e) => e.key === els[1]!.key)!.status,
    ).toBe('local');
    // A rebuild rewrites every screen membership: the cache must not keep the old screens.
    await t.ctl.map.rebuild(project());
    expectSameAsFresh();
    // Raw rows edited behind the engine's back are picked up once the map is invalidated (as the seed does).
    t.ctl.db.prepare("UPDATE observations SET build_id = 'b1'").run();
    t.ctl.map.invalidate(project());
    expectSameAsFresh();
  });
});
