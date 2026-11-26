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
    const sessions = new Set(b.sessions.filter((s) => jobs.has(s.job_id)).map((s) => s.id));
    const findings = new Set(b.findings.filter((f) => sessions.has(f.reported_session_id)).map((f) => f.id));
    // Usage counts the run's own jobs and the verification jobs of its findings.
    const usageJobs = new Set([...jobs, ...b.jobs.filter((j) => j.finding_id && findings.has(j.finding_id)).map((j) => j.id)]);
    expect(m.steps).toBe(b.steps.filter((s) => jobs.has(s.job_id)).length);
    expect(m.coverage.screens_visited).toBeGreaterThan(0);
    expect(m.coverage.ratio).toBeLessThanOrEqual(1);
    expect(m.area_shares.reduce((s, a) => s + a.share, 0)).toBeCloseTo(1);
    expect(m.acts.total).toBe(b.steps.filter((s) => jobs.has(s.job_id) && s.tool === 'act').length);
    expect(m.brain.calls).toBe(b.usage_records.filter((u) => u.job_id && usageJobs.has(u.job_id) && u.source === 'brain').length);
    expect(usageJobs.size).toBeGreaterThan(jobs.size);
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
    // Final snapshots are served as stored while their inputs are unchanged.
    const at = stored()[0]!.computed_at;
    clock.advance(3_600_000);
    expect(t.ctl.runMetrics.get('run_tb0003').computed_at).toBe(at);
  });
});

describe('run metrics after the run ends', () => {
  const findingOf = (runId: string) =>
    t.ctl.db
      .prepare(
        `SELECT f.id, f.project_id FROM findings f JOIN sessions s ON s.id = f.reported_session_id JOIN jobs j ON j.id = s.job_id
          WHERE j.run_id = ? LIMIT 1`,
      )
      .get(runId) as { id: string; project_id: string };
  const addVerificationJob = (f: { id: string; project_id: string }, at: string) => {
    t.ctl.db
      .prepare(
        `INSERT INTO jobs (id, project_id, run_id, kind, persona_id, finding_id, status, created_at, started_at, ended_at)
         VALUES ('job_verify1', ?, NULL, 'repro', 'p', ?, 'completed', ?, ?, ?)`,
      )
      .run(f.project_id, f.id, at, at, at);
    t.ctl.db
      .prepare(
        `INSERT INTO usage_records (id, project_id, at, source, purpose, model, job_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, image_count, duration_ms, cost_usd)
         VALUES ('use_verify1', ?, ?, 'brain', 'brain_turn', 'm', 'job_verify1', 1000, 200, 0, 0, 0, 10, 0.5)`,
      )
      .run(f.project_id, at);
  };

  it('counts usage of the verification jobs of the run’s findings', () => {
    const before = t.ctl.runMetrics.compute('run_tb0001', true);
    addVerificationJob(findingOf('run_tb0001'), clock.now().toISOString());
    const after = t.ctl.runMetrics.compute('run_tb0001', true);
    expect(after.brain.calls).toBe(before.brain.calls + 1);
    expect(after.brain.input_tokens).toBe(before.brain.input_tokens + 1000);
  });

  it('refreshes a final snapshot when a verification job finishes after it', () => {
    const first = t.ctl.runMetrics.snapshot('run_tb0001', true);
    clock.advance(3_600_000);
    // Nothing new: the stored snapshot is served.
    expect(t.ctl.runMetrics.get('run_tb0001').computed_at).toBe(first.computed_at);
    addVerificationJob(findingOf('run_tb0001'), clock.now().toISOString());
    clock.advance(1_000);
    const next = t.ctl.runMetrics.get('run_tb0001');
    expect(next.computed_at).not.toBe(first.computed_at);
    expect(next.final).toBe(true);
    expect(next.brain.calls).toBe(first.brain.calls + 1);
    expect(stored().find((r) => r.run_id === 'run_tb0001')!.final).toBe(1);
    // And then it is stable again.
    clock.advance(60_000);
    expect(t.ctl.runMetrics.get('run_tb0001').computed_at).toBe(next.computed_at);
  });
});
