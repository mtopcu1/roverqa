// The agent's `app.health` decides what becomes of a job on an unhealthy instance (src/health/instances.ts), not the
// `infra_error` on its `job.status`: an agent that reports its start check unhealthy and then ends the job with no
// typed app error still has its job started again on a fresh instance. Classes covered, each named in its test:
// - an unhealthy `app.health` with no `infra_error` on the status frame requeues the job;
// - a typed app error on the status frame alone, with no check that says unhealthy, ends the job as the agent said.
import { afterEach, describe, expect, it } from 'vitest';
import {
  BLANK,
  beginSession,
  closeAll,
  connect,
  delivered,
  endsBlockedByApp,
  protocolErrors,
  reportsBlankStart,
  start,
  takeJob,
} from './scenario.js';

afterEach(closeAll);

describe('an app instance the agent reports unhealthy', () => {
  it('class: the unhealthy check alone sends the job back to the queue for a fresh instance, whatever the status frame says', async () => {
    const w = await start('builtin', { instances: 2 });
    const agent = await connect(w);
    const first = await takeJob(agent);
    expect(first.app?.instance_id).toBe('app-1');
    await beginSession(w, agent, first);
    await reportsBlankStart(w, agent, first);
    // The agent ends the job blocked in its own words only: no typed app error on the status frame.
    const seq = agent.durable('job.status', { job_id: first.job.id, status: 'blocked', detail: 'the start screen was blank' });
    await delivered(w, agent, seq);

    const job = (await w.api('GET', `/api/v1/jobs/${first.job.id}`)).body;
    expect(job.ended_at).toBeNull();
    expect(job.outcome).toBeUndefined();
    expect(job.outcome_summary).toMatch(/^app instance app-1 failed its start screen check \(.*\); starting again on a fresh instance$/);
    const second = await takeJob(agent);
    expect(second.job.id).toBe(first.job.id);
    expect(second.app?.instance_id).toBe('app-2');
    expect(protocolErrors(w)).toEqual([]);
  });

  it('class: a typed app error on the status frame alone, with no check that says unhealthy, ends the job blocked as the agent said', async () => {
    const w = await start('builtin', { instances: 2 });
    const agent = await connect(w);
    const first = await takeJob(agent);
    expect(first.app?.instance_id).toBe('app-1');
    await beginSession(w, agent, first);
    await endsBlockedByApp(w, agent, first);

    const job = (await w.api('GET', `/api/v1/jobs/${first.job.id}`)).body;
    expect(job.status).toBe('blocked');
    expect(job.ended_at).not.toBeNull();
    expect(job.outcome_summary).toBe(BLANK);
    expect(job.outcome).toMatchObject({ type: 'blocked', reason: { known: false, reason: 'app_unhealthy' } });
    // No instance failed: app-1 is as good as app-2 for the next job.
    expect(w.ctl.appInstances.health.failuresOf(first.job.id)).toEqual([]);
    expect(protocolErrors(w)).toEqual([]);
  });
});
