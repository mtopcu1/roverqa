// Verification through the engine (docs/reference/engine-contract.md#verification-plan): the VerificationEngine control
// uses while an engine is enabled. For each suspect it asks the engine for a plan, runs one replay job per strategy
// round through control's JobQueue, sends the agents' attempts on, tells the engine when a round's job ended, and runs
// the strategy the engine names next or takes its report as the verdict. Control then moves and files the finding as
// it does any other (findings/flow.ts), and every view reads the report (engineReport).
//
// Control's calls stay synchronous: the record of each verification is kept here (engine_verifications and friends)
// and the engine is asked in the background, one step at a time per finding. A step that fails (the engine is
// unreachable, refuses or answers out of contract) ends the verification at once, inconclusive with the cause, and the
// retry policy takes it from there; nothing waits on an engine that is down.
//
// A finding whose verification started while the engine was off, and everything else, goes to `fallback` (the layered
// verification by default): the engine is asked only about the findings it was given.
import {
  type CreatePlanRequest,
  DEFAULT_VIEWPORT,
  errorMessage,
  FINDING_VERIFICATION_STATES,
  type Finding,
  type FindingVerification,
  type Job,
  Lead,
  type ReproAnalysisRequest,
  type ReproAnalysisResult,
  type ReproAttempt,
  RoundEndedRequest,
  SessionEnvironment,
  type VerifyAssignment,
  VerifyAttempt,
  VerifyPlan,
  VerifyReport,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { clearPendingVerdict, pendingVerdict, setPendingVerdict, type Verdict } from '../findings/pending-verdict.js';
import {
  layeredVerification,
  type ReproPlan,
  type VerificationEngine,
  type VerificationEngineDeps,
  type VerificationEngineFactory,
} from '../findings/verification.js';
import type { VerificationReport } from '../findings/verification-report.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import type { EngineClient } from './client.js';
import { leadFindingId } from './leads.js';
import { engineReport, engineReproAttempt, findingSuspect, reportVerdict, strategyReproPlan } from './verify-views.js';

/**
 * The plan's deadline (no attempt starts after it) is the engine's to set. Only an older engine, which doesn't offer
 * `plan_deadline` and needs one in the request, gets this much from now.
 */
export const OLDER_ENGINE_PLAN_DEADLINE_MS = 2 * 60 * 60_000;

export type EngineVerifyClient = Pick<EngineClient, 'enabled' | 'serves' | 'createPlan' | 'recordAttempt' | 'roundEnded'>;

type Row = RowOf<'engine_verifications'>;
type JobRow = RowOf<'engine_verify_jobs'>;

const OPEN = new Set(['planning', 'running']);
/** What the target takes from the session the finding was seen in. */
const SEEN = SessionEnvironment.pick({ viewport: true, build_id: true }).partial();
const JOB_END: Partial<Record<Job['status'], RoundEndedRequest['job_end']>> = {
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  // A model service refused: the round ended without a verdict, its attempts say infra_error.
  blocked: 'failed',
};

/** The engine's verification while it is enabled, `fallback` (the layered one by default) for everything else. */
export function engineVerification(
  client: EngineVerifyClient,
  fallback: VerificationEngineFactory = layeredVerification,
): VerificationEngineFactory {
  return (d) => new EngineVerification(d, client, fallback(d));
}

export class EngineVerification implements VerificationEngine {
  /** Background steps per finding, one at a time. */
  private chains = new Map<string, Promise<void>>();

  constructor(
    private readonly d: VerificationEngineDeps,
    private readonly client: EngineVerifyClient,
    readonly fallback: VerificationEngine,
  ) {}

  /** Resolves once every background step queued so far is done (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.chains.size) await Promise.all([...this.chains.values()]);
  }

  verify(findingId: string): void {
    if (!this.client.enabled) {
      // Verified without the engine from now on: forget an earlier engine verification of it.
      this.d.db.prepare('DELETE FROM engine_verifications WHERE finding_id = ?').run(findingId);
      this.fallback.verify(findingId);
      return;
    }
    const f = this.d.findings.get(findingId);
    const now = this.now();
    this.cancelOpenJobs(findingId, 'verification started again', () => {});
    this.d.db
      .prepare(
        `INSERT INTO engine_verifications (finding_id, project_id, state, created_at, updated_at) VALUES (?, ?, 'planning', ?, ?)
         ON CONFLICT (finding_id) DO UPDATE SET state = 'planning', plan_id = NULL, plan_json = NULL, report_json = NULL,
           error = NULL, updated_at = excluded.updated_at`,
      )
      .run(f.id, f.project_id, now, now);
    this.later(f.id, () => this.startPlan(f.id));
  }

  minimise(findingId: string, force = false): void {
    // The engine's report already has the shortest steps that reproduce, like a finding the layers verified already
    // has its analysis: nothing to do after confirmation. A user's (or a backfill's) request runs the analysis anyway,
    // the same as for any other finding; its path shows once it is no longer than the engine's (engineReport).
    if (!force && this.row(findingId)) return;
    this.fallback.minimise(findingId, force);
  }

  owns(jobId: string): { kind: 'replay' | 'analysis' } | null {
    return this.job(jobId) ? { kind: 'replay' } : this.fallback.owns(jobId);
  }

  plan(job: Job): ReproPlan | null {
    const a = this.verifyAssignment(job);
    return a ? strategyReproPlan(this.d.findings.get(a.plan.finding_id), a.plan, a.strategy) : this.fallback.plan(job);
  }

  verifyAssignment(job: Job): VerifyAssignment | null {
    const j = this.job(job.id);
    const plan = j ? this.storedPlan(j.finding_id, j.plan_id) : null;
    return j && plan ? { plan, strategy: j.strategy } : null;
  }

  analysisRequest(job: Job): ReproAnalysisRequest | null {
    return this.job(job.id) ? null : this.fallback.analysisRequest(job);
  }

  onJob(job: Job): void {
    const j = this.job(job.id);
    if (!j) {
      this.fallback.onJob(job);
      return;
    }
    const end = JOB_END[job.status];
    if (!end || j.handled) return;
    if (!j.job_end) this.d.db.prepare('UPDATE engine_verify_jobs SET job_end = ? WHERE job_id = ?').run(end, job.id);
    this.later(j.finding_id, () => this.endRound(job.id));
  }

  onAnalysis(r: ReproAnalysisResult): void {
    this.fallback.onAnalysis(r);
  }

  onAttempt(a: VerifyAttempt): ReproAttempt | null {
    const j = this.job(a.job_id);
    if (!j || j.finding_id !== a.finding_id || j.plan_id !== a.plan_id) return null;
    this.d.db
      .prepare(
        `INSERT OR IGNORE INTO engine_verify_attempts (job_id, attempt_index, plan_id, attempt_json, received_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(a.job_id, a.index, a.plan_id, json(a), this.now());
    // Sent on now; whatever doesn't get through goes again before the round ends.
    this.later(j.finding_id, () => this.sendAttempts(j.plan_id).catch(() => {}));
    return engineReproAttempt(this.d.findings.get(a.finding_id), a);
  }

  verdict(findingId: string): Verdict | null {
    return pendingVerdict(this.d.db, findingId);
  }

  clearVerdict(findingId: string): void {
    clearPendingVerdict(this.d.db, findingId);
  }

  stop(findingId: string, why: string): void {
    this.fallback.stop(findingId, why);
    if (!OPEN.has(this.row(findingId)?.state ?? '')) return;
    const after: (() => void)[] = [];
    this.d.db.transaction(() => {
      this.cancelOpenJobs(findingId, why, (fn) => after.push(fn));
      this.setState(findingId, 'stopped', why);
    })();
    for (const fn of after) fn();
  }

  unhandledJobs(): { job_id: string; finding_id: string }[] {
    const ended = all<{ job_id: string; finding_id: string }>(
      this.d.db,
      'SELECT job_id, finding_id FROM engine_verify_jobs WHERE handled = 0 ORDER BY created_at',
    ).filter((r) => JOB_END[this.d.jobs.status(r.job_id) ?? 'queued'] !== undefined);
    return [...this.fallback.unhandledJobs(), ...ended];
  }

  report(f: Finding): VerificationReport {
    const r = this.row(f.id);
    const report = r?.report_json ? VerifyReport.safeParse(JSON.parse(r.report_json)) : null;
    return report?.success ? engineReport(f, report.data) : this.fallback.report(f);
  }

  // ------------------------------------------------------------------------------------------ steps

  /** Ask the engine for a plan, then queue the first strategy's replay job. */
  private async startPlan(findingId: string): Promise<void> {
    if (this.row(findingId)?.state !== 'planning') return;
    const f = this.d.findings.get(findingId);
    const jobId = this.reportingJob(f);
    if (!jobId) return this.fail(findingId, `the session ${f.reported_session_id} the finding was reported in is gone`);
    const made = findingSuspect(f, jobId, this.lead(f));
    if (!made.ok) return this.fail(findingId, made.reason);
    let plan: VerifyPlan;
    try {
      plan = await this.client.createPlan({ suspect: made.suspect, target: this.target(f), limits: this.limits() });
    } catch (e) {
      return this.fail(findingId, `the engine could not plan the verification: ${errorMessage(e)}`);
    }
    if (plan.finding_id !== f.id) return this.fail(findingId, `the engine planned for ${plan.finding_id}, not ${f.id}`);
    const after: (() => void)[] = [];
    this.d.db.transaction(() => {
      if (this.row(findingId)?.state !== 'planning') return;
      this.d.db
        .prepare("UPDATE engine_verifications SET state = 'running', plan_id = ?, plan_json = ?, updated_at = ? WHERE finding_id = ?")
        .run(plan.id, json(plan), this.now(), findingId);
      this.queueRound(f, plan.id, 0, after);
    })();
    this.flush(after);
    this.d.log?.('info', 'engine verification planned', { finding_id: f.id, plan_id: plan.id, strategies: plan.strategies.length });
  }

  /** A round's job ended: the engine judges the round and names the next strategy, or reports. */
  private async endRound(jobId: string): Promise<void> {
    const j = this.job(jobId);
    if (!j?.job_end || j.handled) return;
    const row = this.row(j.finding_id);
    if (row?.state !== 'running' || row.plan_id !== j.plan_id) return this.markHandled(jobId);
    const plan = this.storedPlan(j.finding_id, j.plan_id);
    if (!plan) return this.fail(j.finding_id, `the stored plan ${j.plan_id} is unreadable`);
    let next: Awaited<ReturnType<EngineVerifyClient['roundEnded']>>;
    try {
      await this.sendAttempts(j.plan_id);
      next = await this.client.roundEnded(j.plan_id, {
        strategy: j.strategy,
        job_id: jobId,
        job_end: RoundEndedRequest.shape.job_end.parse(j.job_end),
        ended_at: this.d.store.job(jobId).ended_at ?? this.now(),
      });
    } catch (e) {
      return this.fail(j.finding_id, `the engine could not judge the round of strategy ${j.strategy + 1}: ${errorMessage(e)}`);
    }
    if (next.next === 'run_strategy' && !plan.strategies[next.strategy])
      return this.fail(j.finding_id, `the engine named strategy ${next.strategy + 1}, which plan ${plan.id} does not have`);
    const after: (() => void)[] = [];
    let decided = false;
    this.d.db.transaction(() => {
      if (this.job(jobId)?.handled || this.row(j.finding_id)?.state !== 'running') return;
      this.markHandled(jobId);
      if (next.next === 'run_strategy') return this.queueRound(this.d.findings.get(j.finding_id), plan.id, next.strategy, after);
      this.d.db
        .prepare("UPDATE engine_verifications SET state = 'done', report_json = ?, updated_at = ? WHERE finding_id = ?")
        .run(json(next.report), this.now(), j.finding_id);
      this.setVerdict(j.finding_id, reportVerdict(next.report));
      decided = true;
    })();
    this.flush(after);
    if (decided) await this.d.onVerdict(j.finding_id);
  }

  /** Every attempt of the plan the engine doesn't have yet, in the order they arrived. */
  private async sendAttempts(planId: string): Promise<void> {
    const rows = all<RowOf<'engine_verify_attempts'>>(
      this.d.db,
      'SELECT * FROM engine_verify_attempts WHERE plan_id = ? AND sent = 0 ORDER BY received_at, job_id, attempt_index',
      planId,
    );
    for (const r of rows) {
      await this.client.recordAttempt(planId, VerifyAttempt.parse(JSON.parse(r.attempt_json)));
      this.d.db.prepare('UPDATE engine_verify_attempts SET sent = 1 WHERE job_id = ? AND attempt_index = ?').run(r.job_id, r.attempt_index);
    }
  }

  /** End the verification now, inconclusive with the cause; control applies it and the retry policy takes it. */
  private async fail(findingId: string, cause: string): Promise<void> {
    const after: (() => void)[] = [];
    let failed = false;
    this.d.db.transaction(() => {
      if (!OPEN.has(this.row(findingId)?.state ?? '')) return;
      this.cancelOpenJobs(findingId, cause, (fn) => after.push(fn));
      this.setState(findingId, 'failed', cause);
      this.setVerdict(findingId, { status: 'inconclusive', summary: cause, reason: cause });
      failed = true;
    })();
    for (const fn of after) fn();
    if (!failed) return;
    this.d.log?.('warn', 'engine verification failed', { finding_id: findingId, error: cause });
    await this.d.onVerdict(findingId);
  }

  // ------------------------------------------------------------------------------------------ helpers

  private later(findingId: string, fn: () => Promise<void>): void {
    const run = (this.chains.get(findingId) ?? Promise.resolve()).then(fn).catch((e) => {
      this.d.log?.('error', 'engine verification step failed', { finding_id: findingId, error: errorMessage(e) });
    });
    this.chains.set(findingId, run);
    void run.then(() => {
      if (this.chains.get(findingId) === run) this.chains.delete(findingId);
    });
  }

  private queueRound(f: Finding, planId: string, strategy: number, after: (() => void)[]): void {
    const job = this.d.jobs.enqueue({ projectId: f.project_id, findingId: f.id, personaFromSessionId: f.reported_session_id }, (fn) =>
      after.push(fn),
    );
    this.d.db
      .prepare('INSERT INTO engine_verify_jobs (job_id, finding_id, plan_id, strategy, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(job.id, f.id, planId, strategy, this.now());
  }

  /** Announce what the transaction wrote, then hand the queued jobs to agents. */
  private flush(after: (() => void)[]): void {
    for (const fn of after) fn();
    if (!after.length) return;
    try {
      this.d.jobs.schedule();
    } catch (e) {
      this.d.log?.('warn', 'scheduling an engine replay job failed; the next pass places it', { error: errorMessage(e) });
    }
  }

  private cancelOpenJobs(findingId: string, why: string, after: (fn: () => void) => void): void {
    for (const r of all<{ job_id: string }>(
      this.d.db,
      'SELECT job_id FROM engine_verify_jobs WHERE finding_id = ? AND handled = 0',
      findingId,
    )) {
      if (this.d.jobs.cancel(r.job_id, why, after)) this.markHandled(r.job_id);
    }
  }

  private markHandled(jobId: string): void {
    this.d.db.prepare('UPDATE engine_verify_jobs SET handled = 1 WHERE job_id = ?').run(jobId);
  }

  private setState(findingId: string, state: 'failed' | 'stopped', error: string): void {
    this.d.db
      .prepare('UPDATE engine_verifications SET state = ?, error = ?, updated_at = ? WHERE finding_id = ?')
      .run(state, error, this.now(), findingId);
  }

  private setVerdict(findingId: string, v: Verdict): void {
    setPendingVerdict(this.d.db, findingId, v);
  }

  private row(findingId: string): Row | undefined {
    return one<Row>(this.d.db, 'SELECT * FROM engine_verifications WHERE finding_id = ?', findingId);
  }

  private job(jobId: string): JobRow | undefined {
    return one<JobRow>(this.d.db, 'SELECT * FROM engine_verify_jobs WHERE job_id = ?', jobId);
  }

  private storedPlan(findingId: string, planId: string): VerifyPlan | null {
    const r = this.row(findingId);
    if (!r?.plan_json || r.plan_id !== planId) return null;
    const p = VerifyPlan.safeParse(JSON.parse(r.plan_json));
    return p.success ? p.data : null;
  }

  /** The job the finding was reported in (the suspect's `job_id`). */
  private reportingJob(f: Finding): string | null {
    return one<{ job_id: string }>(this.d.db, 'SELECT job_id FROM sessions WHERE id = ?', f.reported_session_id)?.job_id ?? null;
  }

  /** The engine's lead the finding was made from, if it was (stored before the finding: engine/leads.ts). */
  private lead(f: Finding): Lead | null {
    const rows = all<{ lead_json: string }>(
      this.d.db,
      "SELECT lead_json FROM engine_leads WHERE project_id = ? AND (finding_id = ? OR (finding_id IS NULL AND status = 'unmapped'))",
      f.project_id,
      f.id,
    );
    for (const r of rows) {
      const lead = Lead.safeParse(JSON.parse(r.lead_json));
      if (lead.success && leadFindingId(lead.data) === f.id) return lead.data;
    }
    return null;
  }

  /** The app to replay on: the project's target, at the viewport and build the finding was seen at. */
  private target(f: Finding): VerifyPlan['target'] {
    const t = this.d.store.project(f.project_id).target;
    const env = one<{ environment_json: string | null }>(
      this.d.db,
      'SELECT environment_json FROM sessions WHERE id = ?',
      f.reported_session_id,
    );
    const parsed = env?.environment_json ? SEEN.safeParse(JSON.parse(env.environment_json)) : null;
    const seen = parsed?.success ? parsed.data : {};
    const url = t.app_mode === 'inside_agent' ? null : (t.instances?.[0]?.url ?? (t.ready.kind === 'url' ? t.ready.url : null));
    return {
      project_id: f.project_id,
      url,
      reset: { url: t.reset_url ?? null, command: t.reset_command },
      viewport: seen.viewport ?? DEFAULT_VIEWPORT,
      app_version: seen.build_id ?? null,
    };
  }

  private limits(): CreatePlanRequest['limits'] {
    const max_host_load = this.d.policy().timing_max_host_load;
    // The plan sets the deadline (the engine, `plan_deadline`); an older engine needs one in the request.
    if (this.client.serves('plan_deadline')) return { max_host_load };
    return { deadline_at: new Date(this.d.clock.now().getTime() + OLDER_ENGINE_PLAN_DEADLINE_MS).toISOString(), max_host_load };
  }

  private now(): string {
    return this.d.clock.now().toISOString();
  }
}

/**
 * A finding's verification by the engine as the API shows it (getFindingVerification): the stored state, the plan's
 * strategies and the report. A decided verification whose report control didn't keep (or can't read any more) is read
 * from the engine with `fetchReport`; when that fails too the view says so in `error` and has no report.
 */
export async function findingVerificationView(
  db: Db,
  findingId: string,
  fetchReport?: (planId: string) => Promise<VerifyReport>,
): Promise<FindingVerification> {
  const r = one<Row>(db, 'SELECT * FROM engine_verifications WHERE finding_id = ?', findingId);
  const base = { finding_id: findingId, plan_id: null, strategies: [], report: null, error: null };
  if (!r) return { ...base, state: 'none', updated_at: null };
  const state = FINDING_VERIFICATION_STATES.find((s) => s === r.state && s !== 'none') ?? 'failed';
  const plan = r.plan_json ? VerifyPlan.safeParse(JSON.parse(r.plan_json)) : null;
  const stored = r.report_json ? VerifyReport.safeParse(JSON.parse(r.report_json)) : null;
  let report = stored?.success ? stored.data : null;
  let error = r.error;
  if (!report && state === 'done' && r.plan_id && fetchReport) {
    try {
      report = await fetchReport(r.plan_id);
    } catch (e) {
      error = `the engine's report could not be read: ${errorMessage(e)}`;
    }
  }
  return {
    ...base,
    state,
    plan_id: r.plan_id,
    strategies: plan?.success ? plan.data.strategies : [],
    report,
    error,
    updated_at: r.updated_at,
  };
}
