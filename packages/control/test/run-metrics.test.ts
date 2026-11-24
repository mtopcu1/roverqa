// Run metrics in SQLite: computed from the fixture rows, snapshot cadence for active runs, final snapshot at run end.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

let t: ReturnType<typeof testControl>;
let clock: ManualClock;
const stored = () =>
  t.ctl.db.prepare('SELECT run_id, final, computed_at FROM run_metrics ORDER BY run_id').all() as {
    run_id: string;
    final: number;
    computed_at: string;
  }[];

beforeEach(async () => {
  clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock });
  await seedFixtures(t.ctl, fixtures());
});
afterEach(() => t.close());

describe('run metrics', () => {
  it('computes from raw rows: steps, coverage, areas, acts, findings, usage', () => {
    const m = t.ctl.runMetrics.compute('run_tb0001', true);
    const b = fixtures();
    const jobs = new Set(b.jobs.filter((j) => j.run_id === 'run_tb0001').map((j) => j.id));
    expect(m.steps).toBe(b.steps.filter((s) => jobs.has(s.job_id)).length);
    expect(m.coverage.screens_visited).toBeGreaterThan(0);
    expect(m.coverage.ratio).toBeLessThanOrEqual(1);
    expect(m.area_shares.reduce((s, a) => s + a.share, 0)).toBeCloseTo(1);
    expect(m.acts.total).toBe(b.steps.filter((s) => jobs.has(s.job_id) && s.tool === 'act').length);
    expect(m.brain.calls).toBe(b.usage_records.filter((u) => u.job_id && jobs.has(u.job_id) && u.source === 'brain').length);
  });

  it('snapshots active runs every few minutes, and once more (final) when the run ends', () => {
    expect(t.ctl.runMetrics.snapshotActive()).toBe(1); // run_tb0003 is running
    expect(stored()).toMatchObject([{ run_id: 'run_tb0003', final: 0 }]);
    clock.advance(60_000);
    expect(t.ctl.runMetrics.snapshotActive()).toBe(0);
    clock.advance(3 * 60_000);
    expect(t.ctl.runMetrics.snapshotActive()).toBe(1);

    t.ctl.runs.stopRun('run_tb0003', 'test');
    for (const j of t.ctl.store.jobsOfRun('run_tb0003'))
      if (j.agent_id && !['completed', 'failed', 'cancelled'].includes(j.status))
        t.ctl.runs.onJobStatus(j.agent_id, j.id, 'completed', null);
    expect(t.ctl.store.run('run_tb0003').ended_at).not.toBeNull();
    expect(stored().find((r) => r.run_id === 'run_tb0003')!.final).toBe(1);
    // Final snapshots are served as stored, never recomputed.
    const at = stored()[0]!.computed_at;
    clock.advance(3_600_000);
    expect(t.ctl.runMetrics.get('run_tb0003').computed_at).toBe(at);
  });
});
