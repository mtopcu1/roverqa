// The visible pipeline: job priority (queue order agents take), finding priority moves, the pipeline grouped by
// finding (stage, state, position, attempts, live progress), and the debounced `pipeline.updated` live event.
import type { Job, LiveEvent, Pipeline, SuspectReport } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noopFindingsFlow } from '../src/findings/findings.js';
import type { DurableControlType } from '../src/runs/runs.js';
import { all } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { appPerAgent, testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';

const P = 'prj_taskboard';
const b = fixtures();
const steps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);

let t: ReturnType<typeof testControl>;
let clock: ManualClock;
let sent: { agent: string; type: DurableControlType; payload: Record<string, unknown> }[];
let events: LiveEvent[];

beforeEach(() => {
  clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  // Only this test's jobs are open.
  t.ctl.db.prepare("UPDATE jobs SET status = 'completed' WHERE status NOT IN ('completed', 'failed', 'cancelled')").run();
  t.ctl.db.prepare('UPDATE agents SET current_job_id = NULL').run();
  t.ctl.findings.flow = noopFindingsFlow;
  // Queue order only: every agent has its own app, so no job waits for an app instance.
  appPerAgent(t.ctl, P);
  sent = [];
  t.ctl.runs.link = {
    isConnected: () => true,
    sendDurable: (agent, type, payload) => sent.push({ agent, type, payload: payload as Record<string, unknown> }),
  };
  events = [];
  t.ctl.bus.subscribe(P, (e) => events.push(e));
});
afterEach(() => t.close());

let n = 0;
async function finding(title: string): Promise<string> {
  const step = steps[5]!;
  const r: SuspectReport = {
    finding_id: `fnd_pipe${String(++n).padStart(4, '0')}`,
    project_id: P,
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title,
    severity: 'S3',
    expected: 'e',
    actual: `actual ${n}`,
    reported_steps: 's',
    symptom_check: 'q?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: null,
  };
  const f = await t.ctl.findings.storeSuspect(r);
  t.ctl.db.prepare("UPDATE findings SET status = 'repro_queued' WHERE id = ?").run(f.id);
  return f.id;
}

let j = 0;
/** A queued repro job of a finding, created now (the clock moves on, so creation order = call order). */
function reproJob(findingId: string): Job {
  clock.advance(1000);
  const job: Job = {
    id: `job_pipe${String(++j).padStart(4, '0')}`,
    project_id: P,
    run_id: null,
    kind: 'repro',
    persona_id: 'per_explorer',
    mode: null,
    finding_id: findingId,
    agent_id: null,
    status: 'queued',
    created_at: clock.now().toISOString(),
    started_at: null,
    ended_at: null,
    outcome_summary: null,
  };
  t.ctl.store.putJob(job);
  return t.ctl.store.job(job.id);
}

const order = (p: Pipeline) => p.findings.filter((f) => f.state === 'queued').map((f) => [f.finding_id, f.position]);
const agent = (id: string) =>
  t.ctl.db
    .prepare(
      "INSERT INTO agents (id, name, platform, version, status, last_heartbeat_at, created_at) VALUES (?, ?, 'linux-container', '0.1.0', 'online', ?, ?)",
    )
    .run(id, id, clock.now().toISOString(), clock.now().toISOString());

describe('job priority', () => {
  it('agents take the highest priority first, then the oldest', async () => {
    const [a, b2, c] = [await finding('A'), await finding('B'), await finding('C')];
    const ja = reproJob(a);
    const jb = reproJob(b2);
    const jc = reproJob(c);
    t.ctl.pipeline.setPriority(P, c, 'next');
    agent('agt_pipe1');
    t.ctl.runs.tick();
    expect(sent.filter((s) => s.type === 'job.assign').map((s) => (s.payload.job as Job).id)).toEqual([jc.id]);
    agent('agt_pipe2');
    t.ctl.runs.tick();
    expect(sent.filter((s) => s.type === 'job.assign').map((s) => (s.payload.job as Job).id)).toEqual([jc.id, ja.id]);
    expect(t.ctl.store.job(jb.id).status).toBe('queued');
  });

  it('a new job of a finding inherits its priority; other jobs stay at 0', async () => {
    const a = await finding('A');
    t.ctl.pipeline.setPriority(P, a, 7);
    expect(reproJob(a).priority).toBe(7);
    const rows = all<{ priority: number }>(t.ctl.db, "SELECT priority FROM jobs WHERE finding_id IS NULL AND status = 'completed'");
    expect(rows.every((r) => r.priority === 0)).toBe(true);
  });
});

describe('finding priority moves', () => {
  it('next, up, down and default reorder the queue; queued jobs follow', async () => {
    const ids = [await finding('A'), await finding('B'), await finding('C')];
    for (const id of ids) reproJob(id);
    const [a, b2, c] = ids as [string, string, string];
    expect(order(t.ctl.pipeline.build(P))).toEqual([
      [a, 1],
      [b2, 2],
      [c, 3],
    ]);

    let p = t.ctl.pipeline.setPriority(P, c, 'next');
    expect(order(p).map(([id]) => id)).toEqual([c, a, b2]);
    expect(all<{ priority: number }>(t.ctl.db, 'SELECT priority FROM jobs WHERE finding_id = ?', c)[0]!.priority).toBe(1);

    p = t.ctl.pipeline.setPriority(P, b2, 'up');
    expect(order(p).map(([id]) => id)).toEqual([c, b2, a]);
    p = t.ctl.pipeline.setPriority(P, c, 'down');
    expect(order(p).map(([id]) => id)).toEqual([b2, c, a]);
    // At the edge: nothing moves.
    p = t.ctl.pipeline.setPriority(P, b2, 'up');
    expect(order(p).map(([id]) => id)).toEqual([b2, c, a]);

    p = t.ctl.pipeline.setPriority(P, b2, 'default');
    expect(p.findings.find((f) => f.finding_id === b2)!.priority).toBe(0);
    expect(t.ctl.findings.get(b2).priority ?? 0).toBe(0);
  });

  it('up / down need a queued job (409); an unknown finding is 404', async () => {
    const a = await finding('A');
    const up = await t.call('POST', `/api/v1/projects/${P}/findings/${a}/priority`, { position: 'up' });
    expect(up.status).toBe(409);
    const none = await t.call('POST', `/api/v1/projects/${P}/findings/fnd_nothere1/priority`, { position: 'next' });
    expect(none.status).toBe(404);
  });
});

describe('pipeline view', () => {
  it('groups by finding: running first with its attempts and live progress, then queued by position', async () => {
    const [a, b2] = [await finding('Running one'), await finding('Queued one')];
    const ja = reproJob(a);
    reproJob(b2);
    // A discovery job of a run, queued: listed apart.
    agent('agt_pipe1');
    t.ctl.runs.tick();
    t.ctl.runs.onJobAccepted('agt_pipe1', ja.id);
    t.ctl.runs.onJobStatus('agt_pipe1', ja.id, 'running', null);
    t.ctl.db
      .prepare(
        "INSERT INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, attempt_index, purpose, reason) VALUES ('rat_pipe0001', ?, ?, ?, ?, 'not_reproduced', 0, 'confirm', 'symptom not seen')",
      )
      .run(a, ja.id, clock.now().toISOString(), clock.now().toISOString());
    t.ctl.pipeline.onProgress({
      job_id: ja.id,
      finding_id: a,
      attempt: 1,
      attempts: 3,
      phase: 'replay',
      step: 3,
      steps: 6,
      expected_screen: 'Task detail',
    });

    const p = t.ctl.pipeline.build(P);
    expect(p.findings.map((f) => [f.finding_id, f.state, f.position])).toEqual([
      [a, 'running', null],
      [b2, 'queued', 1],
    ]);
    const run = p.findings[0]!;
    expect(run.agent_id).toBe('agt_pipe1');
    expect(run.stage).toMatchObject({
      kind: 'repro',
      stage: 'full',
      attempt: { index: 2, of: 3 },
      step: { index: 4, of: 6, expected_screen: 'Task detail', phase: 'replay' },
    });
    expect(run.attempts).toEqual([{ index: 1, outcome: 'not_reproduced', reason: 'symptom not seen', ended_at: expect.any(String) }]);
    expect(run.log.length).toBeGreaterThan(0);

    const http = await t.call('GET', `/api/v1/projects/${P}/pipeline`);
    expect(http.status).toBe(200);
    expect(http.body.findings.map((f: { finding_id: string }) => f.finding_id)).toEqual([a, b2]);
  });

  it('a layer job shows its layer: layer 1 is the repro, layers 2 and 3 are analysis', async () => {
    const a = await finding('Layered');
    const job = reproJob(a);
    const row = (kind: string, layer: string) =>
      t.ctl.db
        .prepare(
          "INSERT OR REPLACE INTO repro_layer_jobs (job_id, finding_id, kind, layer, hypothesis_id, request_json, done, created_at) VALUES (?, ?, ?, ?, NULL, NULL, 0, '2026-11-24T10:00:00.000Z')",
        )
        .run(job.id, a, kind, layer);
    row('replay', 'direct');
    expect(t.ctl.pipeline.build(P).findings[0]!.stage).toMatchObject({ kind: 'repro', stage: 'direct', action: null });
    row('analysis', 'recorded');
    expect(t.ctl.pipeline.build(P).findings[0]!.stage).toMatchObject({ kind: 'analysis', stage: 'recorded', action: 'ask_brain' });
    row('replay', 'inferred');
    expect(t.ctl.pipeline.build(P).findings[0]!.stage).toMatchObject({ kind: 'analysis', stage: 'inferred', action: 'replay' });
  });

  it('a job whose finding is gone is left out instead of breaking the view and its live update', async () => {
    const a = await finding('A');
    reproJob(a);
    const orphan = reproJob(a);
    t.ctl.db.pragma('foreign_keys = OFF');
    t.ctl.db.prepare("UPDATE jobs SET finding_id = 'fnd_gone0001' WHERE id = ?").run(orphan.id);
    t.ctl.db.pragma('foreign_keys = ON');
    expect(t.ctl.pipeline.build(P).findings.map((f) => f.finding_id)).toEqual([a]);
    expect(() => t.ctl.pipeline.flush(P)).not.toThrow();
  });

  it('the full-path replay (the safety net) is a repro, not an analysis', async () => {
    const a = await finding('Full path');
    const job = reproJob(a);
    t.ctl.db
      .prepare(
        "INSERT INTO repro_layer_jobs (job_id, finding_id, kind, layer, hypothesis_id, request_json, done, created_at) VALUES (?, ?, 'replay', 'full', NULL, NULL, 0, '2026-11-24T10:00:00.000Z')",
      )
      .run(job.id, a);
    expect(t.ctl.pipeline.build(P).findings[0]!.stage).toMatchObject({ kind: 'repro', stage: 'full', action: null, hypothesis: null });
  });

  it('a just-reported finding is triage on control', async () => {
    const a = await finding('Fresh');
    t.ctl.db.prepare("UPDATE findings SET status = 'suspect' WHERE id = ?").run(a);
    const f = t.ctl.pipeline.build(P).findings[0]!;
    expect([f.state, f.stage.kind, f.job_id]).toEqual(['control', 'triage', null]);
  });

  it('publishes pipeline.updated once per burst of job changes, and right away on a priority move', async () => {
    const a = await finding('A');
    const job = reproJob(a);
    t.ctl.bus.publish(P, { type: 'job.updated', job });
    t.ctl.bus.publish(P, { type: 'job.updated', job });
    const pipelineEvents = () => events.filter((e) => e.type === 'pipeline.updated');
    expect(pipelineEvents()).toHaveLength(0);
    t.ctl.pipeline.flush();
    expect(pipelineEvents()).toHaveLength(1);
    t.ctl.pipeline.setPriority(P, a, 'next');
    expect(pipelineEvents()).toHaveLength(2);
    t.ctl.pipeline.flush();
    expect(pipelineEvents()).toHaveLength(2);
  });
});

describe('dispatch: verification first, and slots reserved for it', () => {
  const assigned = () => sent.filter((s) => s.type === 'job.assign').map((s) => s.payload.job as Job);
  const discovery = (count: number) =>
    t.ctl.runs.startRun(P, { fleet: [{ persona_id: 'per_explorer', count, mode: { kind: 'discovery', end: { kind: 'manual' } } }] });
  const reserve = (n: number) => t.ctl.store.putProject({ ...t.ctl.store.project(P), reserve_verification_slots: n });
  beforeEach(() => {
    // Only this test's agents count as capacity.
    t.ctl.db.prepare("UPDATE agents SET status = 'offline'").run();
    // Slot reserves, not the vision endpoint's Max parallel (hosts.test.ts › vision endpoint limits).
    t.ctl.settings.update({ vision_endpoints: t.ctl.settings.get().vision_endpoints.map((e) => ({ ...e, max_concurrent_agents: 50 })) });
  });

  it('hands queued verification out before queued discovery, whatever was queued first', async () => {
    reserve(0); // order only
    const run = discovery(1);
    const f = await finding('A');
    const repro = reproJob(f);
    agent('agt_disp1');
    t.ctl.runs.tick();
    expect(assigned().map((j) => j.id)).toEqual([repro.id]);
    agent('agt_disp2');
    t.ctl.runs.tick();
    expect(assigned().map((j) => j.kind)).toEqual(['repro', 'discovery']);
    expect(t.ctl.store.jobsOfRun(run.id)[0]!.status).toBe('assigned');
  });

  it('never preempts a running discovery job for a new verification', async () => {
    agent('agt_disp1');
    const run = discovery(1);
    const [job] = t.ctl.store.jobsOfRun(run.id);
    expect(job!.status).toBe('assigned');
    const repro = reproJob(await finding('A'));
    t.ctl.runs.tick();
    expect(t.ctl.store.job(job!.id).status).toBe('assigned');
    expect(t.ctl.store.job(repro.id).status).toBe('queued');
  });

  it('discovery leaves the last free slot to verification; a verification job takes it', async () => {
    for (const a of ['agt_disp1', 'agt_disp2', 'agt_disp3']) agent(a);
    const run = discovery(3);
    expect(
      t.ctl.store
        .jobsOfRun(run.id)
        .map((j) => j.status)
        .sort(),
    ).toEqual(['assigned', 'assigned', 'queued']);
    // With no verification work the reserved slot just stays free.
    t.ctl.runs.tick();
    expect(assigned()).toHaveLength(2);
    const repro = reproJob(await finding('A'));
    t.ctl.runs.tick();
    expect(t.ctl.store.job(repro.id).status).toBe('assigned');
    expect(t.ctl.store.jobsOfRun(run.id).filter((j) => j.status === 'queued')).toHaveLength(1);
  });

  it('with one slot in total discovery still runs (no reserve below two slots)', () => {
    agent('agt_disp1');
    const run = discovery(1);
    expect(t.ctl.store.jobsOfRun(run.id)[0]!.status).toBe('assigned');
  });

  it('follows the project setting: 0 = no reserve, 2 = two slots kept', () => {
    for (const a of ['agt_disp1', 'agt_disp2', 'agt_disp3', 'agt_disp4']) agent(a);
    reserve(2);
    discovery(4);
    expect(assigned()).toHaveLength(2);
    reserve(0);
    t.ctl.runs.tick();
    expect(assigned()).toHaveLength(4);
  });
});

describe('why a queued job waits', () => {
  const discovery = (count: number) =>
    t.ctl.runs.startRun(P, { fleet: [{ persona_id: 'per_explorer', count, mode: { kind: 'discovery', end: { kind: 'manual' } } }] });
  const waits = () =>
    t.ctl.pipeline
      .build(P)
      .jobs.filter((j) => j.state === 'queued')
      .map((j) => j.wait_reason);
  beforeEach(() => t.ctl.db.prepare("UPDATE agents SET status = 'offline'").run());

  it('names the blocker: no agent, the verification reserve, a usage cap', async () => {
    discovery(1);
    t.ctl.runs.tick();
    expect(waits()).toEqual([{ code: 'no_agent', detail: 'no agent is connected and no host is online (see Hosts)' }]);

    for (const a of ['agt_wait1', 'agt_wait2']) agent(a);
    t.ctl.store.putProject({ ...t.ctl.store.project(P), reserve_verification_slots: 1 });
    discovery(1);
    t.ctl.runs.tick();
    expect(waits()).toEqual([{ code: 'verification_reserve', detail: 'the last free slot is kept for verification' }]);

    t.ctl.runs.caps = { evaluate: () => {}, canDispatch: () => false };
    t.ctl.runs.tick();
    expect(waits()).toEqual([{ code: 'usage_cap', detail: 'a usage cap is stopping new jobs (Settings → Limits)' }]);
  });

  it('a job behind the last free agent still says it waits for one', () => {
    agent('agt_wait1');
    discovery(2);
    t.ctl.runs.tick();
    expect(waits()).toEqual([{ code: 'no_agent', detail: expect.any(String) }]);
  });

  it('a job that leaves the queue has no wait reason', () => {
    agent('agt_wait1');
    discovery(1);
    t.ctl.runs.tick();
    expect(t.ctl.pipeline.build(P).jobs.map((j) => j.wait_reason ?? null)).toEqual([null]);
  });
});
