// Typed job and run ends. Classes covered, each named in its test:
// - a job ends with one outcome, whoever ended it (the agent's last word, a refusal, control's own decision), and a
//   job that goes back to the queue has none;
// - the end of a run is derived from the outcomes of its jobs by one rule: work done, else blocked with the reason,
//   else failed with the error, else cancelled.
import { type InfraError, infraUnknown, type JobOutcome, unknown } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type EndedJob, jobOutcomeOf, runEnd, runEndFields } from '../src/runs/run-report.js';
import type { DurableControlType } from '../src/runs/runs.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';

const P = 'prj_taskboard';
let t: ReturnType<typeof testControl>;
afterEach(() => t?.close());

function refusal(kind: InfraError['kind'], service: InfraError['service'] = 'vision'): InfraError {
  return {
    service,
    kind,
    http_status: null,
    provider_message: 'said so',
    endpoint: null,
    retry_at: null,
    at: '2026-12-01T10:00:00.000Z',
  };
}

function setup(agents: string[], count = agents.length) {
  const clock = new ManualClock('2026-12-01T10:00:00.000Z');
  t = testControl({ clock });
  const ctl = t.ctl;
  appPerAgent(ctl);
  ctl.store.putProject({ ...ctl.store.project(P), reserve_verification_slots: 0 });
  ctl.runs.link = { isConnected: () => true, sendDurable: (_a: string, _t: DurableControlType, _p: unknown) => {} };
  for (const id of agents)
    ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', 'online', ?, ?)",
      )
      .run(id, id, clock.now().toISOString(), clock.now().toISOString());
  const run = ctl.runs.startRun(P, {
    fleet: [{ persona_id: 'per_explorer', count, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
  } as never);
  const jobs = () => ctl.store.jobsOfRun(run.id);
  const agentOf = (jobId: string) => ctl.store.job(jobId).agent_id ?? '';
  return { ctl, run, jobs, agentOf };
}

describe('the end of a run', () => {
  it('class: a run whose jobs were all blocked ends blocked, with the reason, not completed', () => {
    const { ctl, run, jobs, agentOf } = setup(['agt_a', 'agt_b']);
    for (const job of jobs()) ctl.runs.onJobStatus(agentOf(job.id), job.id, 'blocked', 'the service answered 503', refusal('server'));
    expect(ctl.runs.end(run.id)).toEqual({
      type: 'blocked',
      reason: infraUnknown({ service: 'vision', kind: 'outage' }, 'the service answered 503'),
    });
    const stored = ctl.store.run(run.id);
    expect(stored.status).not.toBe('completed');
    expect(stored).toMatchObject({ status: 'failed', end_reason: 'infra_error' });
  });

  it('class: a blocked job beside jobs cancelled before they started is still a blocked run', () => {
    const { ctl, run, jobs, agentOf } = setup(['agt_a'], 2);
    const [a, b] = jobs();
    expect(b!.status).toBe('queued');
    ctl.runs.stopRun(run.id, 'stopped by a person');
    expect(ctl.store.job(b!.id)).toMatchObject({ status: 'cancelled', started_at: null, outcome: { type: 'cancelled' } });
    ctl.runs.onJobStatus(agentOf(a!.id), a!.id, 'blocked', 'the app did not answer', refusal('network', 'app'));
    expect(ctl.runs.end(run.id)).toEqual({ type: 'blocked', reason: unknown('app_unhealthy', 'the app did not answer') });
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'failed', end_reason: 'infra_error' });
  });

  it('class: the run has no end while a job of it has not ended', () => {
    const { ctl, run, jobs, agentOf } = setup(['agt_a', 'agt_b']);
    const [a] = jobs();
    ctl.runs.onJobStatus(agentOf(a!.id), a!.id, 'completed', 'done');
    expect(ctl.runs.end(run.id)).toBeNull();
    expect(ctl.store.run(run.id).ended_at).toBeNull();
  });

  const o = (outcome: JobOutcome, started = true): EndedJob => ({ outcome, started });
  const blocked = (reason = unknown('app_unhealthy')): JobOutcome => ({ type: 'blocked', reason });
  it.each<[string, EndedJob[], ReturnType<typeof runEnd>]>([
    ['one job completed beside a blocked one', [o(blocked()), o({ type: 'completed' })], { type: 'completed' }],
    [
      'a job that gave up did its work',
      [o({ type: 'gave_up', said: 'nothing left to try' }), o({ type: 'failed', error: 'x' })],
      { type: 'completed' },
    ],
    ['a job stopped after it started did work', [o({ type: 'cancelled' }), o(blocked())], { type: 'completed' }],
    ['blocked beats failed', [o({ type: 'failed', error: 'boom' }), o(blocked())], { type: 'blocked', reason: unknown('app_unhealthy') }],
    [
      'the reason most blocked jobs gave',
      [
        o(blocked(unknown('not_tracked'))),
        o(blocked(infraUnknown({ service: 'vision', kind: 'budget' }))),
        o(blocked(infraUnknown({ service: 'vision', kind: 'budget' }))),
      ],
      { type: 'blocked', reason: infraUnknown({ service: 'vision', kind: 'budget' }) },
    ],
    ['the first reason on a tie', [o(blocked(unknown('not_tracked'))), o(blocked())], { type: 'blocked', reason: unknown('not_tracked') }],
    [
      'only failures: the first error',
      [o({ type: 'failed', error: 'boom' }), o({ type: 'cancelled' }, false)],
      { type: 'failed', error: 'boom' },
    ],
    ['nothing ever started', [o({ type: 'cancelled' }, false), o({ type: 'cancelled' }, false)], { type: 'cancelled' }],
  ])('rule: %s', (_name, jobs, end) => {
    expect(runEnd(jobs)).toEqual(end);
  });

  it('a stored run keeps why it was stopped only when work was done', () => {
    expect(runEndFields({ type: 'completed' }, 'timeout')).toEqual({ status: 'completed', end_reason: 'timeout' });
    expect(runEndFields({ type: 'completed' }, null)).toEqual({ status: 'completed', end_reason: 'done' });
    expect(runEndFields({ type: 'blocked', reason: unknown('app_unhealthy') }, 'manual_stop')).toEqual({
      status: 'failed',
      end_reason: 'infra_error',
    });
    expect(runEndFields({ type: 'failed', error: 'boom' }, null)).toEqual({ status: 'failed', end_reason: 'error' });
    expect(runEndFields({ type: 'cancelled' }, 'manual_stop')).toEqual({ status: 'cancelled', end_reason: 'manual_stop' });
  });
});

describe('the end of a job', () => {
  it('class: every way a job ends leaves one outcome on it', () => {
    const { ctl, jobs, agentOf } = setup(['agt_a', 'agt_b', 'agt_c']);
    const [a, b, c] = jobs();
    ctl.runs.onJobStatus(agentOf(a!.id), a!.id, 'completed', 'done');
    ctl.runs.onJobStatus(agentOf(b!.id), b!.id, 'failed', 'the browser crashed');
    ctl.runs.onJobStatus(agentOf(c!.id), c!.id, 'blocked', 'out of credits', refusal('budget'));
    expect(jobs().map((j) => j.outcome)).toEqual([
      { type: 'completed' },
      { type: 'failed', error: 'the browser crashed' },
      { type: 'blocked', reason: infraUnknown({ service: 'vision', kind: 'budget' }, 'out of credits') },
    ]);
  });

  it("class: the agent's last word stays when it fits the status the job ends in", async () => {
    const { ctl, jobs, agentOf } = setup(['agt_a']);
    const [a] = jobs();
    const said: JobOutcome = { type: 'gave_up', said: 'the sign-in never worked' };
    ctl.store.putJob({ ...ctl.store.job(a!.id), outcome: said });
    ctl.runs.onJobStatus(agentOf(a!.id), a!.id, 'completed', 'gave_up: the sign-in never worked');
    expect(ctl.store.job(a!.id).outcome).toEqual(said);
  });

  it('class: an outcome that contradicts the status the job ends in does not stay', () => {
    expect(jobOutcomeOf('failed', { type: 'completed' }, 'agent did not stop within 30 s', null)).toEqual({
      type: 'failed',
      error: 'agent did not stop within 30 s',
    });
    expect(jobOutcomeOf('blocked', undefined, null, null)).toEqual({ type: 'blocked', reason: unknown('not_tracked') });
    expect(jobOutcomeOf('cancelled', { type: 'completed' }, null, null)).toEqual({ type: 'cancelled' });
    expect(jobOutcomeOf('failed', undefined, '  ', null)).toEqual({ type: 'failed', error: 'the job failed' });
  });

  it('class: a job that goes back to the queue has no outcome', () => {
    const { ctl, run, jobs, agentOf } = setup(['agt_a', 'agt_b']);
    const [a] = jobs();
    ctl.runs.onJobStatus(agentOf(a!.id), a!.id, 'blocked', 'out of credits', refusal('budget'));
    expect(ctl.store.run(run.id).queue_hold).toBeTruthy();
    ctl.runs.holds.resume(run.id);
    const again = ctl.store.job(a!.id);
    expect(again.outcome).toBeUndefined();
    expect(['queued', 'assigned']).toContain(again.status);
  });
});
