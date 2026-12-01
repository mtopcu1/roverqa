// The verification boundary (docs/reference/findings.md#verification-boundary): control verifies a lead only through
// one VerificationEngine, given as a Control option (the layered engine by default). A fake engine here proves the
// pipeline needs nothing else: it starts the verification, routes the engine's jobs to it, applies its verdict,
// confirms, asks it for plans and analysis requests, and the scheduler asks it which jobs need an app.
import type { Finding, Job, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineVerification } from '../src/engine/verification.js';
import type { Verdict } from '../src/findings/pending-verdict.js';
import { LayeredVerification, type ReproPlan, type VerificationEngine, type VerificationEngineDeps } from '../src/findings/verification.js';
import { verificationReport } from '../src/findings/verification-report.js';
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

let n = 0;
function report(clock: ManualClock): SuspectReport {
  const step = steps[5]!;
  return {
    finding_id: `fnd_ve${String(++n).padStart(6, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Engine boundary ${n}`,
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

/** An engine that records what control asks of it and answers from what the test sets. */
class FakeEngine implements VerificationEngine {
  readonly calls: string[] = [];
  readonly jobs = new Map<string, 'replay' | 'analysis'>();
  readonly verdicts = new Map<string, Verdict>();
  constructor(readonly deps: VerificationEngineDeps) {}
  verify(findingId: string): void {
    this.calls.push(`verify ${findingId}`);
  }
  minimise(findingId: string, force = false): void {
    this.calls.push(`minimise ${findingId}${force ? ' force' : ''}`);
  }
  owns(jobId: string) {
    const kind = this.jobs.get(jobId);
    return kind ? { kind } : null;
  }
  plan(job: Job): ReproPlan | null {
    this.calls.push(`plan ${job.id}`);
    return null;
  }
  analysisRequest(job: Job) {
    this.calls.push(`analysisRequest ${job.id}`);
    return null;
  }
  onJob(job: Job): void {
    this.calls.push(`onJob ${job.id} ${job.status}`);
  }
  onAnalysis(): void {
    this.calls.push('onAnalysis');
  }
  verdict(findingId: string): Verdict | null {
    return this.verdicts.get(findingId) ?? null;
  }
  clearVerdict(findingId: string): void {
    this.verdicts.delete(findingId);
  }
  stop(findingId: string, why: string): void {
    this.calls.push(`stop ${findingId}: ${why}`);
  }
  unhandledJobs() {
    return [];
  }
  report(f: Finding) {
    return verificationReport(f);
  }
}

function withFake(clock: ManualClock) {
  let fake: FakeEngine | null = null;
  const t = testControl({
    clock,
    verificationEngine: (deps) => {
      fake = new FakeEngine(deps);
      return fake;
    },
  });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  open.push(t);
  return { t, fake: fake! };
}

const job = (f: Finding, id: string, status: Job['status']): Job => ({
  id,
  project_id: f.project_id,
  run_id: null,
  kind: 'repro',
  persona_id: 'p',
  mode: null,
  finding_id: f.id,
  agent_id: null,
  status,
  created_at: '2026-11-24T10:00:00.000Z',
  started_at: null,
  ended_at: null,
  outcome_summary: null,
});

describe('VerificationEngine: the one interface control verifies a lead through', () => {
  it('a suspect is verified, its verdict applied and the finding confirmed, all through the given engine', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const { t, fake } = withFake(clock);
    expect(t.ctl.findingsFlow.engine).toBe(fake);
    // The engine gets control's queue, never its own: the seam from runs/job-queue.ts.
    expect(typeof fake.deps.jobs.enqueue).toBe('function');

    const f = await t.ctl.findings.storeSuspect(report(clock));
    await vi.waitFor(() => expect(fake.calls).toContain(`verify ${f.id}`));
    expect(t.ctl.findings.get(f.id).status).toBe('repro_queued');

    // A job the engine owns: started, then ended with a verdict the engine stored.
    fake.jobs.set('job_fake0000001', 'replay');
    t.ctl.bus.publish(f.project_id, { type: 'job.updated', job: job(f, 'job_fake0000001', 'running') });
    await vi.waitFor(() => expect(t.ctl.findings.get(f.id).status).toBe('repro_running'));
    fake.verdicts.set(f.id, { status: 'reproduced', summary: '3/3 attempts reproduced', reason: null });
    t.ctl.bus.publish(f.project_id, { type: 'job.updated', job: job(f, 'job_fake0000001', 'completed') });
    await vi.waitFor(() => expect(t.ctl.findings.get(f.id).status).toBe('confirmed'));
    expect(fake.verdicts.has(f.id)).toBe(false);
    // Confirmed: the engine is asked to shorten the path (no GitHub here, so nothing is filed).
    expect(fake.calls).toContain(`minimise ${f.id}`);
    expect(fake.calls.filter((c) => c.startsWith('onJob'))).toEqual(['onJob job_fake0000001 running', 'onJob job_fake0000001 completed']);
  });

  it('a verdict that is not reproduced moves the finding without confirming it', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const { t, fake } = withFake(clock);
    const f = await t.ctl.findings.storeSuspect(report(clock));
    await vi.waitFor(() => expect(fake.calls).toContain(`verify ${f.id}`));
    fake.jobs.set('job_fake0000002', 'replay');
    fake.verdicts.set(f.id, { status: 'inconclusive', summary: 'lost', reason: 'the job failed without finished attempts' });
    t.ctl.bus.publish(f.project_id, { type: 'job.updated', job: job(f, 'job_fake0000002', 'failed') });
    await vi.waitFor(() => expect(t.ctl.findings.get(f.id).status).toBe('inconclusive'));
    expect(fake.calls).not.toContain(`minimise ${f.id}`);
  });

  it("plans, analysis requests and the scheduler's questions about a job go to the engine", async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const { t, fake } = withFake(clock);
    const f = await t.ctl.findings.storeSuspect(report(clock));
    await vi.waitFor(() => expect(fake.calls).toContain(`verify ${f.id}`));
    fake.jobs.set('job_fake0000003', 'analysis');
    const analysis = job(f, 'job_fake0000003', 'queued');
    const replay = job(f, 'job_fake0000004', 'queued');

    expect(t.ctl.findingsFlow.reproAssignment(replay)).toBeNull();
    expect(t.ctl.findingsFlow.reproAnalysis(analysis)).toBeNull();
    expect(fake.calls).toEqual(expect.arrayContaining(['plan job_fake0000004', 'analysisRequest job_fake0000003']));
    expect(t.ctl.findingsFlow.isLayerJob(analysis.id)).toBe(true);
    expect(t.ctl.findingsFlow.isLayerJob(replay.id)).toBe(false);
    // An analysis job asks the brain only: it needs no app, and a rejected one fails instead of waiting.
    expect(t.ctl.runs.failOnReject?.(analysis, 'rejected')).toBe(true);
    expect(t.ctl.runs.failOnReject?.(replay, 'rejected')).toBe(false);

    t.ctl.findings.transition(f.id, 'rejected', 'user', null);
    await t.ctl.findingsFlow.onDismissed(t.ctl.findings.get(f.id));
    expect(fake.calls.at(-1)).toBe(`stop ${f.id}: verification stopped: the finding was set to rejected by a user`);
  });

  it("the default engine asks the engine's plans while one is enabled, the layered one otherwise", () => {
    const t = testControl();
    open.push(t);
    const engine = t.ctl.findingsFlow.engine;
    expect(engine).toBeInstanceOf(EngineVerification);
    expect(engine.fallback).toBeInstanceOf(LayeredVerification);
    expect(t.ctl.findingsFlow.layers).toBe((engine.fallback as LayeredVerification).layers);
  });
});
