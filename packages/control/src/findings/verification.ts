// The verification engine (docs/reference/findings.md#verification-boundary): the one interface control calls to
// verify a lead. Control (FindingsPipeline) owns the finding's status, triage, dedupe and filing; the engine owns
// how a lead is replayed, how its path is shortened and what the verdict is. It queues its jobs only through the
// JobQueue it is given (runs/job-queue.ts). Control takes the engine as a factory (ControlOptions.verificationEngine);
// LayeredVerification, over ReproLayers, is the default.
//
// The calls stay synchronous: control calls them inside the transaction that moves the finding (better-sqlite3 can't
// hold one across an await). An engine in another process keeps a local record of its verifications here (state and
// verdict, as ReproLayers does in repro_layer_jobs) and syncs it in the background; it reads the map only through
// the `map` it is given (map/provider.ts).
import type {
  Finding,
  FindingsPolicy,
  Job,
  JobAssignment,
  ReproAnalysisRequest,
  ReproAnalysisResult,
  ReproAttempt,
  VerifyAssignment,
  VerifyAttempt,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { JobQueue } from '../runs/job-queue.js';
import type { RawStore } from '../store/raw.js';
import { all } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import type { Findings } from './findings.js';
import type { Verdict } from './pending-verdict.js';
import { ReproLayers, type ReproLayersDeps, setupPath } from './repro-layers.js';
import { phashLookup } from './repro-plan.js';
import { responseCheck } from './timing.js';
import { type VerificationReport, verificationReport } from './verification-report.js';

export type ReproPlan = NonNullable<JobAssignment['repro']>;

const TERMINAL_JOB = new Set<Job['status']>(['completed', 'failed', 'cancelled']);

/** What control asks of a verification engine. Every call is synchronous and atomic: a throw leaves nothing behind. */
export interface VerificationEngine {
  /** The engine this one hands every finding it doesn't verify itself to, when it has one. */
  readonly fallback?: VerificationEngine;
  /** Start verifying a lead: a finding control moved to `repro_queued`. The verdict comes later (`verdict`). */
  verify(findingId: string): void;
  /** Shorten the repro path of a confirmed or filed finding (`force`: again, even when it was done). */
  minimise(findingId: string, force?: boolean): void;
  /** The engine's own job, and what it is for (a replay needs an app; an analysis asks the brain only). */
  owns(jobId: string): { kind: 'replay' | 'analysis' } | null;
  /** The plan of a repro job for its JobAssignment, built now from the current map; null for an analysis job. */
  plan(job: Job): ReproPlan | null;
  /** The brain request of an analysis job for its JobAssignment; null for every other job. */
  analysisRequest(job: Job): ReproAnalysisRequest | null;
  /** An engine replay job's plan and strategy for its JobAssignment; null (or missing) for every other job. */
  verifyAssignment?(job: Job): VerifyAssignment | null;
  /**
   * An agent's attempt of an engine replay job (`verify.attempt`): kept for the engine, and returned as the finding's
   * repro attempt for control to store. Null when it is not one of the engine's jobs.
   */
  onAttempt?(attempt: VerifyAttempt): ReproAttempt | null;
  /** One of the engine's jobs changed (started, ended). The attempts of a replay are stored before it ends. */
  onJob(job: Job): void;
  /** The brain's answer to an analysis job (`repro.analysis`). */
  onAnalysis(r: ReproAnalysisResult): void;
  /** The verdict the engine reached and control has not applied yet; null while it is still verifying. */
  verdict(findingId: string): Verdict | null;
  /** Control applied the verdict (in the same transaction as the finding's move). */
  clearVerdict(findingId: string): void;
  /** Stop verifying and shortening: open jobs are cancelled, the analysis ends. A no-op when nothing runs. */
  stop(findingId: string, why: string): void;
  /** Jobs of the engine that ended while nobody handled their end (a restart): control hands them to `onJob` again. */
  unhandledJobs(): { job_id: string; finding_id: string }[];
  /** What every view shows of a finding's verification (the issue, its labels, the repro PDF): one path, one round. */
  report(f: Finding): VerificationReport;
}

/** What control gives an engine. */
export interface VerificationEngineDeps {
  db: Db;
  clock: Clock;
  bus: EventBus;
  store: RawStore;
  findings: Findings;
  map: ReproLayersDeps['map'];
  policy: () => FindingsPolicy;
  /** The only way to queue, cancel and place repro jobs. */
  jobs: JobQueue;
  log?: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
  /** Called once shortening a filed finding's path is done (its issue follows). Errors are logged, never thrown. */
  onDone: (f: Finding) => Promise<void>;
  /** An engine that reaches a verdict outside `onJob` and `onAnalysis` (in the background) has control apply it now. */
  onVerdict: (findingId: string) => Promise<void>;
}

/** How Control builds its engine: `ControlOptions.verificationEngine`, `layeredVerification` by default. */
export type VerificationEngineFactory = (deps: VerificationEngineDeps) => VerificationEngine;

/**
 * The default engine: layered verification on fresh apps (repro-layers.ts). Every call goes to `layers` when it is
 * made, so a test that replaces one of its methods reaches it.
 */
export class LayeredVerification implements VerificationEngine {
  readonly layers: ReproLayers;

  constructor(private readonly d: VerificationEngineDeps) {
    this.layers = new ReproLayers(d);
  }

  verify(findingId: string): void {
    this.layers.verify(findingId);
  }

  minimise(findingId: string, force = false): void {
    this.layers.start(findingId, force);
  }

  owns(jobId: string): { kind: 'replay' | 'analysis' } | null {
    const row = this.layers.layerJob(jobId);
    return row ? { kind: row.kind } : null;
  }

  plan(job: Job): ReproPlan | null {
    if (job.kind !== 'repro' || !job.finding_id) return null;
    const layer = this.layers.layerJob(job.id);
    // An analysis job carries a ReproAnalysisRequest (analysisRequest), not a plan.
    if (layer?.kind === 'analysis') return null;
    const f = this.d.findings.get(job.finding_id);
    const project = this.d.store.project(job.project_id);
    const policy = this.d.policy();
    const plan: ReproPlan = {
      finding_id: f.id,
      path: f.repro_path,
      symptom_check: f.symptom_check,
      ...(f.symptom_kind ? { symptom_kind: f.symptom_kind } : {}),
      crop_hint: f.gate?.symptom?.image.crop_of ?? null,
      attempts: policy.repro_attempts,
      reset: { url: project.target.reset_url ?? null, command: project.target.reset_command },
      title: f.title,
      expected: f.expected,
      actual: f.actual,
      reported_steps: f.reported_steps,
      purpose: 'confirm',
      hypothesis_id: null,
      // Sign-in after every reset, before AI-located steps or a brain-guided attempt (never start logged out).
      setup: setupPath(this.layers.sourceSteps(f), phashLookup(this.d.map)),
      response_check: responseCheck(f, policy.timing_max_host_load),
    };
    // A repro job the layers don't know (queued before they were the repro) replays the recorded path.
    return layer ? this.layers.replayPlan(job, plan) : plan;
  }

  analysisRequest(job: Job): ReproAnalysisRequest | null {
    return this.layers.analysisRequest(job);
  }

  onJob(job: Job): void {
    this.layers.onJob(job);
  }

  onAnalysis(r: ReproAnalysisResult): void {
    this.layers.onAnalysis(r);
  }

  verdict(findingId: string): Verdict | null {
    return this.layers.pendingVerdict(findingId);
  }

  clearVerdict(findingId: string): void {
    this.layers.clearVerdict(findingId);
  }

  stop(findingId: string, why: string): void {
    this.layers.stopVerification(findingId, why);
  }

  unhandledJobs(): { job_id: string; finding_id: string }[] {
    // Open layer jobs whose job the queue reports ended (a job it no longer has is left alone, as before).
    return all<{ job_id: string; finding_id: string }>(
      this.d.db,
      'SELECT job_id, finding_id FROM repro_layer_jobs WHERE done = 0 ORDER BY created_at',
    ).filter((r) => {
      const status = this.d.jobs.status(r.job_id);
      return status !== null && TERMINAL_JOB.has(status);
    });
  }

  report(f: Finding): VerificationReport {
    return verificationReport(f);
  }
}

export const layeredVerification: VerificationEngineFactory = (d) => new LayeredVerification(d);
