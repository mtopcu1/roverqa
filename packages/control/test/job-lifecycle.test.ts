// Every way a job ends goes through one step: the agent is freed, the host slot and claims are released, and the run
// ends when its last job does. The run's stop reason survives a restart.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type DurableControlType, REPRO_JOB_MAX_MINUTES } from '../src/runs/runs.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';

const P = 'prj_taskboard';
const KEY = 'b'.repeat(64);
let t: ReturnType<typeof testControl>;
let dir: string | null = null;
afterEach(() => {
  t.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function setup(opts: { dbPath?: string; clock?: ManualClock } = {}) {
  const clock = opts.clock ?? new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock, ...(opts.dbPath ? { dbPath: opts.dbPath, encryptionKey: KEY } : {}) });
  const ctl = t.ctl;
  appPerAgent(ctl);
  ctl.store.putProject({ ...ctl.store.project(P), reserve_verification_slots: 0 });
  const sent: { agent: string; type: DurableControlType; payload: Record<string, unknown> }[] = [];
  const link = {
    isConnected: () => true,
    sendDurable: (agent: string, type: DurableControlType, payload: unknown) => {
      sent.push({ agent, type, payload: payload as Record<string, unknown> });
    },
  };
  ctl.runs.link = link;
  const agent = (id: string) =>
    ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', 'online', ?, ?)",
      )
      .run(id, id, clock.now().toISOString(), clock.now().toISOString());
  const agentRow = (id: string) => ctl.db.prepare('SELECT status, current_job_id FROM agents WHERE id = ?').get(id);
  const start = (minutes: number | null = null) =>
    ctl.runs.startRun(P, {
      fleet: [
        {
          persona_id: 'per_explorer',
          count: 1,
          mode: { kind: 'discovery', end: minutes == null ? { kind: 'manual' } : { kind: 'duration', minutes } },
        },
      ],
    } as never);
  return { ctl, clock, sent, link, agent, agentRow, start };
}

describe('one end-of-job step', () => {
  it('a run whose only job cannot be assigned ends failed', () => {
    const { ctl, agent, start } = setup();
    const run = start();
    ctl.store.putProject({ ...ctl.store.project(P), personas: [] });
    agent('agt_a');
    ctl.runs.tick();
    const [j] = ctl.store.jobsOfRun(run.id);
    expect(j).toMatchObject({ status: 'failed', outcome_summary: expect.stringMatching(/^cannot assign: persona/) });
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'failed', end_reason: 'error' });
  });

  it('a job that fails on rejection frees its agent and claims and ends its run', () => {
    const { ctl, agent, agentRow, start } = setup();
    ctl.runs.failOnReject = () => true;
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    expect(j!.status).toBe('assigned');
    ctl.db
      .prepare(
        "INSERT INTO claims (id, project_id, job_id, agent_id, area, created_at, expires_at) VALUES ('clm_1', ?, ?, 'agt_a', 'x', ?, ?)",
      )
      .run(P, j!.id, '2026-11-24T10:00:00.000Z', '2026-11-24T11:00:00.000Z');
    ctl.runs.onJobRejected('agt_a', j!.id, 'no analysis here');
    expect(ctl.store.job(j!.id)).toMatchObject({ status: 'failed', outcome_summary: 'rejected: no analysis here' });
    expect(agentRow('agt_a')).toEqual({ status: 'online', current_job_id: null });
    expect(ctl.db.prepare("SELECT released_at FROM claims WHERE id = 'clm_1'").get()).toEqual({ released_at: expect.any(String) });
    expect(ctl.store.run(run.id).status).toBe('failed');
  });

  it('a job.assign that cannot be sent leaves the agent free and the job failed, not the agent stuck busy', () => {
    const { ctl, link, agent, agentRow, start } = setup();
    link.sendDurable = () => {
      throw new Error('agent row gone');
    };
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    expect(j).toMatchObject({ status: 'failed', agent_id: null, outcome_summary: 'cannot assign: agent row gone' });
    expect(agentRow('agt_a')).toEqual({ status: 'online', current_job_id: null });
    expect(ctl.store.run(run.id).status).toBe('failed');
  });

  it('a run stopped at its time limit ends with end_reason timeout, also after a restart', () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-lifecycle-'));
    const dbPath = join(dir, 'control.db');
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    let s = setup({ dbPath, clock });
    s.agent('agt_a');
    const run = s.start(5);
    const [j] = s.ctl.store.jobsOfRun(run.id);
    s.ctl.runs.onJobAccepted('agt_a', j!.id);
    s.ctl.runs.onJobStatus('agt_a', j!.id, 'running', null);
    clock.advance(5 * 60_000 + 1);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id).status).toBe('stopping');
    // Restart before the agent confirms the stop.
    t.close();
    s = setup({ dbPath, clock });
    s.ctl.runs.onJobStatus('agt_a', j!.id, 'cancelled', 'stopped');
    expect(s.ctl.store.run(run.id)).toMatchObject({ status: 'completed', end_reason: 'timeout' });
  });
});

describe('stopping that never ends', () => {
  it('a job whose agent never confirms the stop fails after the stop grace + 2 min, and the agent is freed', () => {
    const { ctl, clock, sent, agent, agentRow, start } = setup();
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    ctl.runs.onJobAccepted('agt_a', j!.id);
    ctl.runs.onJobStatus('agt_a', j!.id, 'running', null);
    ctl.runs.stopRun(run.id, 'stopped from the dashboard');
    expect(sent.some((f) => f.type === 'job.stop')).toBe(true);
    expect(ctl.store.job(j!.id).status).toBe('stopping');
    const grace = ctl.settings.get().timeouts.stop_grace_ms;

    clock.advance(grace + 2 * 60_000 - 1);
    ctl.runs.tick();
    expect(ctl.store.job(j!.id).status).toBe('stopping');

    clock.advance(2);
    ctl.runs.tick();
    expect(ctl.store.job(j!.id)).toMatchObject({
      status: 'failed',
      outcome_summary: expect.stringMatching(/^agent did not stop within \d+ s/),
    });
    expect(agentRow('agt_a')).toEqual({ status: 'online', current_job_id: null });
    expect(ctl.store.run(run.id)).toMatchObject({ status: 'failed' });
  });
});

describe('rejections', () => {
  it('a job rejected by 3 different agents fails with the reason; before that it waits and shows the last reason', () => {
    const { ctl, agent, start } = setup();
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    ctl.runs.onJobRejected('agt_a', j!.id, 'repro job without a repro plan');
    expect(ctl.store.job(j!.id)).toMatchObject({
      status: 'queued',
      outcome_summary: expect.stringMatching(/^rejected by 1 agent: repro job without a repro plan/),
    });
    for (const id of ['agt_b', 'agt_c']) {
      agent(id);
      ctl.runs.tick();
      expect(ctl.store.job(j!.id)).toMatchObject({ status: 'assigned', agent_id: id });
      ctl.runs.onJobRejected(id, j!.id, 'repro job without a repro plan');
    }
    expect(ctl.store.job(j!.id)).toMatchObject({
      status: 'failed',
      outcome_summary: 'rejected by every agent (3): repro job without a repro plan',
    });
    expect(ctl.store.run(run.id).status).toBe('failed');
  });

  it('"agent paused" does not count, and the agents that rejected are remembered across a restart', () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-reject-'));
    const dbPath = join(dir, 'control.db');
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    let s = setup({ dbPath, clock });
    s.agent('agt_a');
    const run = s.start();
    const [j] = s.ctl.store.jobsOfRun(run.id);
    s.ctl.runs.onJobRejected('agt_a', j!.id, 'agent paused');
    s.ctl.db.prepare("UPDATE agents SET status = 'online' WHERE id = 'agt_a'").run();
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id)).toMatchObject({ status: 'assigned', agent_id: 'agt_a' });
    s.ctl.runs.onJobRejected('agt_a', j!.id, 'no browser');
    t.close();
    s = setup({ dbPath, clock });
    s.ctl.db.prepare("UPDATE agents SET status = 'online' WHERE id = 'agt_a'").run();
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id)).toMatchObject({ status: 'queued', agent_id: null });
  });
});

describe('the note on a job that has not ended', () => {
  it('a note about waiting for another agent is removed when the job is assigned', () => {
    const { ctl, agent, start } = setup();
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    ctl.runs.onJobRejected('agt_a', j!.id, 'no browser');
    expect(ctl.store.job(j!.id).outcome_summary).toMatch(/^rejected by 1 agent: no browser/);
    agent('agt_b');
    ctl.runs.tick();
    expect(ctl.store.job(j!.id)).toMatchObject({ status: 'assigned', agent_id: 'agt_b', outcome_summary: null });
  });

  it('a job that starts again keeps its note while it runs, and a stop by hand ends with what the agent said only', () => {
    const { ctl, agent, start } = setup();
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    ctl.runs.onJobAccepted('agt_a', j!.id);
    ctl.runs.onExecutorLost('agt_a', j!.id, 'host offline');
    const note = 'lost its agent 1 time: host offline; waiting to start again';
    expect(ctl.store.job(j!.id)).toMatchObject({ status: 'assigned', agent_id: 'agt_a', outcome_summary: note });
    ctl.runs.onJobAccepted('agt_a', j!.id);
    ctl.runs.onJobStatus('agt_a', j!.id, 'running', null);
    expect(ctl.store.job(j!.id).outcome_summary).toBe(note);

    ctl.runs.stopRun(run.id, 'enough');
    expect(ctl.store.job(j!.id)).toMatchObject({ status: 'stopping', outcome_summary: note });
    ctl.runs.onJobStatus('agt_a', j!.id, 'cancelled', 'stopped');
    expect(ctl.store.job(j!.id)).toMatchObject({ status: 'cancelled', outcome_summary: 'stopped' });
  });

  it('a job refused and then lost keeps the later note when it is assigned', () => {
    const { ctl, agent, start } = setup();
    agent('agt_a');
    const run = start();
    const [j] = ctl.store.jobsOfRun(run.id);
    ctl.runs.onJobRejected('agt_a', j!.id, 'no browser');
    agent('agt_b');
    ctl.runs.tick();
    ctl.runs.onJobRejected('agt_b', j!.id, 'no browser');
    expect(ctl.store.job(j!.id).outcome_summary).toMatch(/^rejected by 2 agents: no browser/);
    agent('agt_c');
    ctl.runs.tick();
    expect(ctl.store.job(j!.id)).toMatchObject({ status: 'assigned', agent_id: 'agt_c', outcome_summary: null });
    ctl.runs.onJobAccepted('agt_c', j!.id);
    ctl.runs.onExecutorLost('agt_c', j!.id, 'host offline');
    expect(ctl.store.job(j!.id)).toMatchObject({
      status: 'assigned',
      agent_id: 'agt_c',
      outcome_summary: 'lost its agent 1 time: host offline; waiting to start again',
    });
  });
});

describe('repro job deadline', () => {
  it('a repro job that runs past its deadline is stopped, and its end says it timed out', () => {
    const { ctl, clock, sent, agent, start } = setup();
    const run = start();
    const [d] = ctl.store.jobsOfRun(run.id);
    ctl.runs.stopRun(run.id, 'not this one');
    const repro = {
      ...d!,
      id: 'job_repro00001',
      kind: 'repro' as const,
      run_id: null,
      mode: null,
      status: 'queued' as const,
      ended_at: null,
    };
    ctl.store.putJob(repro);
    agent('agt_a');
    ctl.runs.tick();
    expect(ctl.store.job(repro.id)).toMatchObject({ status: 'assigned', agent_id: 'agt_a' });
    ctl.runs.onJobAccepted('agt_a', repro.id);
    ctl.runs.onJobStatus('agt_a', repro.id, 'running', null);

    clock.advance(REPRO_JOB_MAX_MINUTES * 60_000 - 1);
    ctl.runs.tick();
    expect(ctl.store.job(repro.id).status).toBe('running');

    clock.advance(2);
    ctl.runs.tick();
    expect(ctl.store.job(repro.id).status).toBe('stopping');
    expect(sent.filter((f) => f.type === 'job.stop').at(-1)!.payload).toMatchObject({ job_id: repro.id, reason: 'timeout' });
    ctl.runs.onJobStatus('agt_a', repro.id, 'cancelled', 'stopped');
    expect(ctl.store.job(repro.id)).toMatchObject({
      status: 'cancelled',
      outcome_summary: `repro timed out after ${REPRO_JOB_MAX_MINUTES} min (stopped)`,
    });
  });
});
