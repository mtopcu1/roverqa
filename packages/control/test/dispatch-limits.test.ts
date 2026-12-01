// The dispatcher's limits, driven through Runs with the manual clock: a timed discovery job and a mission stop at
// their deadline (and not before), a manual run has none, and with one app instance a second job waits in the queue
// until the first ends (never two jobs on one app).
import type { ProjectConfig } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const P = fixtures().project.id;
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

function setup() {
  const clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock });
  const ctl = t.ctl;
  ctl.store.putProject({ ...ctl.store.project(P), reserve_verification_slots: 0 });
  const sent: { agent: string; type: string; payload: Record<string, unknown> }[] = [];
  ctl.runs.link = {
    isConnected: () => true,
    sendDurable: (agent: string, type: string, payload: unknown) => {
      sent.push({ agent, type, payload: payload as Record<string, unknown> });
    },
  } as never;
  const agent = (id: string) =>
    ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', 'online', ?, ?)",
      )
      .run(id, id, clock.now().toISOString(), clock.now().toISOString());
  const start = (mode: unknown, count = 1) => ctl.runs.startRun(P, { fleet: [{ persona_id: 'per_explorer', count, mode }] } as never);
  /** Accept and start the job on the agent it was assigned to. */
  const running = (jobId: string) => {
    const j = ctl.store.job(jobId);
    ctl.runs.onJobAccepted(j.agent_id!, j.id);
    ctl.runs.onJobStatus(j.agent_id!, j.id, 'running', null);
  };
  const stops = () => sent.filter((f) => f.type === 'job.stop').map((f) => f.payload);
  return { ctl, clock, agent, start, running, stops };
}

describe('job time limits', () => {
  it('a timed discovery job is stopped one tick after its deadline, not before', () => {
    const s = setup();
    appPerAgent(s.ctl);
    s.agent('agt_a');
    const run = s.start({ kind: 'discovery', end: { kind: 'duration', minutes: 30 } });
    const [j] = s.ctl.store.jobsOfRun(run.id);
    s.running(j!.id);
    s.clock.advance(30 * 60_000 - 1000);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id).status).toBe('running');
    s.clock.advance(1000);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id).status).toBe('stopping');
    expect(s.stops()).toEqual([expect.objectContaining({ job_id: j!.id, reason: 'timeout' })]);
  });

  it('a mission is stopped at its timeout', () => {
    const s = setup();
    appPerAgent(s.ctl);
    s.agent('agt_a');
    const run = s.start({ kind: 'mission', goal: 'break the filters', timeout_minutes: 10 });
    const [j] = s.ctl.store.jobsOfRun(run.id);
    s.running(j!.id);
    s.clock.advance(10 * 60_000 - 1000);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id).status).toBe('running');
    s.clock.advance(1000);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(j!.id).status).toBe('stopping');
    expect(s.stops()).toEqual([expect.objectContaining({ job_id: j!.id, reason: 'timeout' })]);
  });

  it('a manual run and a mission without a timeout have no deadline', () => {
    const s = setup();
    appPerAgent(s.ctl);
    s.agent('agt_a');
    s.agent('agt_b');
    const manual = s.start({ kind: 'discovery', end: { kind: 'manual' } });
    const mission = s.start({ kind: 'mission', goal: 'x', timeout_minutes: null, no_timeout_acknowledged: true });
    const ids = [...s.ctl.store.jobsOfRun(manual.id), ...s.ctl.store.jobsOfRun(mission.id)].map((j) => j.id);
    for (const id of ids) s.running(id);
    s.clock.advance(7 * 24 * 3600_000);
    s.ctl.runs.tick();
    expect(ids.map((id) => s.ctl.store.job(id).status)).toEqual(['running', 'running']);
    expect(s.stops()).toEqual([]);
  });
});

describe('one job per app', () => {
  it('with one app instance, a second job stays queued until the first ends', () => {
    const s = setup();
    const p = s.ctl.store.project(P);
    s.ctl.store.putProject({
      ...p,
      target: { ...p.target, app_mode: 'next_to_rover', instances: [{ id: 'app-1', url: 'http://127.0.0.1:3001', serves: 'all' }] },
    } as ProjectConfig);
    s.agent('agt_a');
    s.agent('agt_b');
    const run = s.start({ kind: 'discovery', end: { kind: 'manual' } }, 2);
    s.ctl.runs.tick();
    const jobs = () => s.ctl.store.jobsOfRun(run.id).sort((a, b) => a.id.localeCompare(b.id));
    const assigned = jobs().filter((j) => j.status === 'assigned');
    expect(assigned).toHaveLength(1);
    expect(assigned[0]!.app_instance?.id).toBe('app-1');
    const waiting = jobs().find((j) => j.status === 'queued')!;
    expect(waiting).toBeDefined();
    // Two idle agents, but no second app: the job waits however often the dispatcher runs.
    s.running(assigned[0]!.id);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(waiting.id).status).toBe('queued');
    // The first job ends: its instance is free and the waiting job gets it.
    s.ctl.runs.onJobStatus(assigned[0]!.agent_id!, assigned[0]!.id, 'completed', null);
    s.ctl.runs.tick();
    expect(s.ctl.store.job(waiting.id)).toMatchObject({ status: 'assigned', app_instance: { id: 'app-1' } });
  });
});

describe('verification bursts', () => {
  /** Two free agents, a slot kept for verification, a discovery job and `n` queued repro jobs. */
  function burst(verification_burst: number, n = 6) {
    const s = setup();
    appPerAgent(s.ctl);
    s.ctl.store.putProject({ ...s.ctl.store.project(P), reserve_verification_slots: 1, verification_burst });
    s.ctl.runs.reproAssignment = () => ({ repro: null, repro_analysis: null, verify: null }) as never;
    s.agent('agt_a');
    s.agent('agt_b');
    for (let i = 1; i <= n; i++)
      s.ctl.store.putJob({
        id: `job_repro${String(i).padStart(4, '0')}`,
        project_id: P,
        run_id: null,
        kind: 'repro',
        persona_id: 'per_explorer',
        mode: null,
        finding_id: null,
        agent_id: null,
        status: 'queued',
        created_at: s.clock.now().toISOString(),
        started_at: null,
        ended_at: null,
        outcome_summary: null,
      });
    // Starting the run runs the dispatcher: the queued verification takes both slots first.
    const run = s.start({ kind: 'discovery', end: { kind: 'manual' } });
    const discovery = s.ctl.store.jobsOfRun(run.id)[0]!;
    /** Ends the job an agent holds, then runs the dispatcher; returns the agent's next job. */
    const finish = (agentId: string) => {
      s.ctl.runs.onJobStatus(agentId, s.ctl.store.agent(agentId)!.current_job_id!, 'completed', null);
      s.ctl.runs.tick();
      return s.ctl.store.job(s.ctl.store.agent(agentId)!.current_job_id!);
    };
    return { s, discovery, finish };
  }

  it('after verification_burst verification jobs in a row, a waiting discovery job takes the next free slot, reserved or not', () => {
    const { s, discovery, finish } = burst(3);
    s.ctl.runs.tick();
    // Verification goes first: both slots, and the discovery job waits (the last free slot is kept anyway).
    expect(s.ctl.store.job(discovery.id).status).toBe('queued');
    expect(finish('agt_a').kind).toBe('repro');
    // The third verification job in a row: the burst is used up.
    expect(s.ctl.store.job(discovery.id).status).toBe('queued');
    expect(finish('agt_b')).toMatchObject({ id: discovery.id, status: 'assigned' });
    // The streak starts again: verification goes first once more.
    expect(finish('agt_a').kind).toBe('repro');
  });

  it('verification_burst 0: verification always goes first', () => {
    const { s, discovery, finish } = burst(0);
    s.ctl.runs.tick();
    for (let i = 0; i < 4; i++) expect(finish(i % 2 ? 'agt_b' : 'agt_a').kind).toBe('repro');
    expect(s.ctl.store.job(discovery.id).status).toBe('queued');
  });

  it('defaults to 3', () => {
    const s = setup();
    expect(s.ctl.store.project(P).verification_burst).toBe(3);
  });
});
