// GET /api/v1/metrics: one JSON snapshot of control (queue, recent jobs, health, storage, agents, hosts) for
// monitoring without shell access.
import { ControlMetrics } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('control metrics', () => {
  it('counts the queue by wait reason, recent jobs by status, storage, agents and hosts', async () => {
    const clock = new ManualClock();
    const t = testControl({ clock, blobQuotaBytes: 10 * 1024 * 1024 });
    cleanup = t.close;
    const ctl = t.ctl;
    const run = ctl.runs.startRun('prj_taskboard', {
      fleet: [{ persona_id: 'per_explorer', count: 2, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    ctl.runs.tick();
    const [a, b] = ctl.store.jobsOfRun(run.id);
    // Two jobs that ended: one 30 min ago (both windows), one 3 h ago (24 h only).
    const at = (minAgo: number) => new Date(clock.now().getTime() - minAgo * 60_000).toISOString();
    ctl.store.putJob({ ...a!, id: 'job_done1', status: 'completed', created_at: at(40), ended_at: at(30) });
    ctl.store.putJob({ ...b!, id: 'job_fail1', status: 'failed', created_at: at(200), ended_at: at(180) });
    ctl.store.putJob({ ...b!, id: 'job_old1', status: 'failed', created_at: at(3000), ended_at: at(2000) });

    const res = await t.call('GET', '/api/v1/metrics');
    expect(res.status).toBe(200);
    const m = ControlMetrics.parse(res.body);
    expect(m.at).toBe(clock.now().toISOString());
    expect(m.queue).toEqual({ queued: 2, by_wait_reason: { no_agent: 2 } });
    expect(m.jobs.active).toEqual({ queued: 2 });
    expect(m.jobs.ended_last_hour).toEqual({ completed: 1 });
    expect(m.jobs.ended_last_day).toEqual({ completed: 1, failed: 1 });
    expect(m.storage.db_bytes).toBeGreaterThan(0);
    expect(m.storage).toMatchObject({ blob_bytes: 0, blob_quota_bytes: 10 * 1024 * 1024 });
    expect(m.agents).toEqual({ total: 0, by_status: {} });
    expect(m.hosts).toEqual({ total: 0, by_status: {} });
    expect(m.health.summary.status).toBe('unknown');
    // Before the first health run every check is listed as unknown.
    expect(new Set(Object.values(m.health.checks))).toEqual(new Set(['unknown']));
  });

  it('lists each health check with its status once the checks ran', async () => {
    const t = testControl();
    cleanup = t.close;
    await t.ctl.health.run(null);
    const m = ControlMetrics.parse((await t.call('GET', '/api/v1/metrics')).body);
    const report = t.ctl.health.report();
    expect(Object.keys(m.health.checks).sort()).toEqual(report.checks.map((c) => c.id).sort());
    for (const c of report.checks) expect(m.health.checks[c.id]).toBe(c.status);
    expect(m.health.summary.status).toBe(report.summary.status);
  });

  it('needs an API token or a session', async () => {
    const t = testControl();
    cleanup = t.close;
    expect((await t.app.request('/api/v1/metrics')).status).toBe(401);
  });
});
