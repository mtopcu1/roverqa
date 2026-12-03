// The JobQueue seam (docs/reference/findings.md#verification-boundary): verification queues, cancels and places its
// repro jobs only through it. RunsJobQueue is the default, backed by the jobs table and the dispatcher; ReproLayers
// works the same against any other queue and never writes a jobs row itself.
import type { Finding, Job, LiveEvent, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { noopFindingsFlow } from '../src/findings/findings.js';
import { ReproLayers } from '../src/findings/repro-layers.js';
import { type AfterCommit, type JobQueue, type ReproJobSpec, RunsJobQueue } from '../src/runs/job-queue.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';

const b = fixtures();
const steps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);
const image = steps[3]!.screenshot_after;

const open: ReturnType<typeof testControl>[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});

function control(clock: ManualClock) {
  const t = testControl({ clock });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  open.push(t);
  return t;
}

let n = 0;
function report(clock: ManualClock): SuspectReport {
  const step = steps[5]!;
  return {
    finding_id: `fnd_jq${String(++n).padStart(6, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Job queue ${n}`,
    severity: 'S4',
    expected: 'e',
    actual: `actual ${n}`,
    reported_steps: 's',
    symptom_check: 'q?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: { act: null, symptom: { question: 'Is X shown?', answer: 'yes', explanation: 'y', image } },
  } as unknown as SuspectReport;
}

/** A finding in repro_queued that control's own flow left alone (so only the layers under test act on it). */
async function queuedFinding(t: ReturnType<typeof testControl>, clock: ManualClock): Promise<Finding> {
  t.ctl.findings.flow = noopFindingsFlow;
  const f = await t.ctl.findings.storeSuspect(report(clock));
  return t.ctl.findings.transition(f.id, 'repro_queued', 'control', null);
}

/** A JobQueue that keeps its jobs in memory: proves the layers need nothing else. */
class MemoryQueue implements JobQueue {
  readonly jobs = new Map<string, Job>();
  readonly specs: ReproJobSpec[] = [];
  readonly cancelled: { jobId: string; why: string }[] = [];
  scheduled = 0;
  private seq = 0;
  enqueue(spec: ReproJobSpec, after: AfterCommit = (fn) => fn()): Job {
    this.specs.push(spec);
    const job: Job = {
      id: `job_mem${String(++this.seq).padStart(5, '0')}`,
      project_id: spec.projectId,
      run_id: null,
      kind: 'repro',
      persona_id: 'p',
      mode: null,
      finding_id: spec.findingId,
      agent_id: null,
      status: 'queued',
      created_at: '2026-11-24T10:00:00.000Z',
      started_at: null,
      ended_at: null,
      outcome_summary: null,
    };
    this.jobs.set(job.id, job);
    after(() => {});
    return job;
  }
  cancel(jobId: string, why: string): Job | null {
    this.cancelled.push({ jobId, why });
    const job = this.jobs.get(jobId);
    if (job?.status !== 'queued') return null;
    const out: Job = { ...job, status: 'cancelled', outcome_summary: why };
    this.jobs.set(jobId, out);
    return out;
  }
  status(jobId: string) {
    return this.jobs.get(jobId)?.status ?? null;
  }
  schedule(): void {
    this.scheduled++;
  }
  onReproJob(): () => void {
    return () => {};
  }
}

function layersWith(t: ReturnType<typeof testControl>, clock: ManualClock, jobs: JobQueue) {
  return new ReproLayers({
    db: t.ctl.db,
    clock,
    bus: t.ctl.bus,
    store: t.ctl.store,
    findings: t.ctl.findings,
    map: t.ctl.mapProvider,
    policy: () => t.ctl.settings.get().findings,
    jobs,
  });
}

const reproJobRows = (t: ReturnType<typeof testControl>, findingId: string) =>
  (t.ctl.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE finding_id = ? AND kind = 'repro'").get(findingId) as { n: number }).n;

describe('ReproLayers: jobs only through the JobQueue', () => {
  it('queues, places and cancels through the queue, and writes no jobs row', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f = await queuedFinding(t, clock);
    const q = new MemoryQueue();
    const layers = layersWith(t, clock, q);

    layers.verify(f.id);
    expect(q.specs).toEqual([{ projectId: f.project_id, findingId: f.id, personaFromSessionId: f.reported_session_id }]);
    expect(q.scheduled).toBe(1);
    const [jobId] = [...q.jobs.keys()];
    expect(layers.layerJob(jobId!)).toMatchObject({ finding_id: f.id, kind: 'replay', done: 0 });
    expect(reproJobRows(t, f.id)).toBe(0);

    layers.stopVerification(f.id, 'test stop');
    expect(q.cancelled).toEqual([{ jobId, why: 'test stop' }]);
    expect(q.status(jobId!)).toBe('cancelled');
    expect(layers.layerJob(jobId!)).toMatchObject({ done: 1 });
    expect(reproJobRows(t, f.id)).toBe(0);
  });

  it('a job the queue reports ended moves the layers on, still without a jobs row', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f = await queuedFinding(t, clock);
    const q = new MemoryQueue();
    const layers = layersWith(t, clock, q);
    layers.verify(f.id);
    const first = [...q.jobs.values()][0]!;
    // Lost without attempts (the fixture records nothing replayable, so this was the full path): the round ends
    // inconclusive, never "not reproduced".
    layers.onJob({ ...first, status: 'failed', outcome_summary: 'agent lost' });
    expect(layers.layerJob(first.id)).toMatchObject({ layer: 'full', done: 1 });
    expect(layers.pendingVerdict(f.id)).toMatchObject({ status: 'inconclusive' });
    expect(q.scheduled).toBe(q.specs.length);
    expect(reproJobRows(t, f.id)).toBe(0);
  });
});

describe('RunsJobQueue: the default queue', () => {
  it('stores a queued repro job as the reporting persona, announced and placed only when told', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f = await queuedFinding(t, clock);
    let ticks = 0;
    const q = new RunsJobQueue({ db: t.ctl.db, store: t.ctl.store, bus: t.ctl.bus, clock, tick: () => ticks++, recall: () => {} });
    const events: LiveEvent[] = [];
    t.ctl.bus.subscribe(f.project_id, (e) => events.push(e));
    const later: (() => void)[] = [];

    const job = q.enqueue({ projectId: f.project_id, findingId: f.id, personaFromSessionId: f.reported_session_id }, (fn) =>
      later.push(fn),
    );
    const reporting = t.ctl.store.job(t.ctl.store.session(f.reported_session_id).job_id);
    expect(t.ctl.store.job(job.id)).toMatchObject({ kind: 'repro', status: 'queued', finding_id: f.id, persona_id: reporting.persona_id });
    expect(q.status(job.id)).toBe('queued');
    expect(events.filter((e) => e.type === 'job.updated')).toEqual([]);
    expect(ticks).toBe(0);
    for (const fn of later) fn();
    expect(events.filter((e) => e.type === 'job.updated')).toHaveLength(1);
    q.schedule();
    expect(ticks).toBe(1);
  });

  it("falls back to the project's first persona when the reporting one is gone", async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f = await queuedFinding(t, clock);
    const reporting = t.ctl.store.job(t.ctl.store.session(f.reported_session_id).job_id);
    t.ctl.db.prepare('UPDATE jobs SET persona_id = ? WHERE id = ?').run('persona_gone', reporting.id);
    const q = new RunsJobQueue({ db: t.ctl.db, store: t.ctl.store, bus: t.ctl.bus, clock, tick: () => {}, recall: () => {} });
    const job = q.enqueue({ projectId: f.project_id, findingId: f.id, personaFromSessionId: f.reported_session_id });
    expect(job.persona_id).toBe(t.ctl.store.project(f.project_id).personas[0]!.id);
  });

  it('cancels only a job that has not started; a running or missing one is left alone', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f = await queuedFinding(t, clock);
    const q = new RunsJobQueue({ db: t.ctl.db, store: t.ctl.store, bus: t.ctl.bus, clock, tick: () => {}, recall: () => {} });
    const spec = { projectId: f.project_id, findingId: f.id, personaFromSessionId: f.reported_session_id };
    const queued = q.enqueue(spec);
    const running = q.enqueue(spec);
    t.ctl.store.putJob({ ...running, status: 'running', started_at: clock.now().toISOString() });

    expect(q.cancel(queued.id, 'superseded')).toMatchObject({ status: 'cancelled', outcome_summary: 'superseded' });
    expect(q.status(queued.id)).toBe('cancelled');
    expect(q.cancel(running.id, 'superseded')).toBeNull();
    expect(q.status(running.id)).toBe('running');
    expect(q.cancel('job_missing00001', 'superseded')).toBeNull();
    expect(q.status('job_missing00001')).toBeNull();
  });

  it("reports the changes of a finding's repro jobs and nothing else", async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f = await queuedFinding(t, clock);
    const q = new RunsJobQueue({ db: t.ctl.db, store: t.ctl.store, bus: t.ctl.bus, clock, tick: () => {}, recall: () => {} });
    const seen: string[] = [];
    const off = q.onReproJob(f.project_id, (j) => seen.push(`${j.id}:${j.status}`));
    const job = q.enqueue({ projectId: f.project_id, findingId: f.id, personaFromSessionId: f.reported_session_id });
    const other = t.ctl.store.job(t.ctl.store.session(f.reported_session_id).job_id);
    t.ctl.bus.publish(f.project_id, { type: 'job.updated', job: other });
    t.ctl.bus.publish(f.project_id, { type: 'job.updated', job: { ...job, finding_id: null } });
    off();
    t.ctl.bus.publish(f.project_id, { type: 'job.updated', job: { ...job, status: 'running' } });
    expect(seen).toEqual([`${job.id}:queued`]);
  });
});
