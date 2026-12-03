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
  type Finding,
  isTerminalJobStatus,
  type Job,
  type JobStatus,
  Lead,
  type ReproAnalysisRequest,
  type ReproAnalysisResult,
  type ReproAttempt,
  RoundEndedRequest,
  type Verdict as SentVerdict,
  SessionEnvironment,
  type Unknown,
  unknown,
  type VerifyAssignment,
  VerifyAttempt,
  VerifyPlan,
  type VerifyPlanV2,
  VerifyReport,
} from '@roverqa/shared';
import type { CheckerOf } from '../checker/checkers.js';
import type { CheckerHost } from '../checker/host.js';
import { clearPendingVerdict, pendingVerdict, setPendingVerdict, type Verdict } from '../findings/pending-verdict.js';
import {
  layeredVerification,
  type ReproPlan,
  type VerificationEngine,
  type VerificationEngineDeps,
  type VerificationEngineFactory,
} from '../findings/verification.js';
import type { VerificationReport } from '../findings/verification-report.js';
import type { StoredLead as SentLead, StoredLeadCheck, StoredLeadPlan } from '../store/leads.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import { conflict, notFound } from '../util/errors.js';
import { newId, ulid } from '../util/ids.js';
import type { EngineClient } from './client.js';
import { leadFindingId, sentLeads } from './leads.js';
import {
  checkPersona,
  engineReport,
  engineReproAttempt,
  findingSuspect,
  reasonText,
  reportVerdict,
  STATUS_OF,
  strategyReproPlan,
} from './verify-views.js';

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

export { findingVerificationView } from './verify-views.js';

// ---------------------------------------------------------------------------------------------------------------------
// Leads as sent: the check of a lead
//
// A check is asked for by lead id and nothing else. Its checker (the one of the run that produced the lead) answers
// with the plan to replay; control stores the plan as sent, queues one replay job that carries it, and when that
// job has ended asks for the verdict. The verdict and the judgement of every attempt are stored as sent, and the
// lead takes the status of the verdict one to one. Control judges nothing and builds no record of its own.
//
// A checker that cannot answer makes the check wait, with the reason, for as long as it takes: nothing is given up
// and no other checker is asked in its place. A lead with a held gate is never checked.

export const LEAD_CHECKS_EVERY_MS = 5_000;

/** How the reason of a check that stopped on a held gate starts. */
const HELD = 'the lead is held';

export class LeadChecks {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly d: Pick<CheckerHost, 'checkers' | 'store' | 'db' | 'clock' | 'bus' | 'log'>) {}

  /**
   * A lead was read from its checker. One that passed the gate, is open and was never checked gets its check; a
   * held lead never does, whatever else is true of it.
   */
  onLead(lead: SentLead): void {
    if (lead.lead.gate.type !== 'passed' || lead.status !== 'open') return;
    // Checked before: only a check that stopped because the lead was held then is followed by a new one by itself.
    const last = this.d.store.leads.checksOf(lead.project_id, lead.lead_id).at(-1);
    if (last && !(last.state === 'stopped' && lead.status_reason?.startsWith(HELD))) return;
    this.open(lead);
  }

  /**
   * A person asks for the check of a lead. A lead that is being checked keeps its check. A held lead is refused
   * with the reason it is held for, and so is one that was set aside.
   */
  request(projectId: string, leadId: string): StoredLeadCheck {
    const lead = this.d.store.leads.get(projectId, leadId);
    if (!lead) throw notFound('lead', leadId);
    if (lead.lead.gate.type === 'held')
      throw conflict(`lead ${leadId} is held (${lead.lead.gate.reason}): it is not sent to verification`, {
        gate: lead.lead.gate,
      });
    if (lead.status === 'dismissed' || lead.status === 'closed') throw conflict(`lead ${leadId} is ${lead.status}: it is not checked`);
    return this.openCheckOf(lead) ?? this.open(lead);
  }

  /** A person sets a lead aside: its open check stops, and a replay job that has not started is cancelled. */
  dismiss(projectId: string, leadId: string): SentLead {
    const { store } = this.d;
    if (!store.leads.get(projectId, leadId)) throw notFound('lead', leadId);
    const at = this.now();
    const cancelled: Job[] = [];
    const lead = this.d.db.transaction(() => {
      for (const check of store.leads.checksOf(projectId, leadId)) {
        if (check.state !== 'requested' && check.state !== 'running') continue;
        store.leads.stopCheck(check.id, at);
        cancelled.push(...this.cancelQueued(check, 'the lead was dismissed', at));
      }
      return store.leads.setStatus(projectId, leadId, 'dismissed', null, at);
    })();
    for (const job of cancelled) this.d.bus.publish(job.project_id, { type: 'job.updated', job });
    return lead;
  }

  /**
   * One step of every open check, after the leads that should have a check and have none got theirs (a lead stored
   * right before control stopped). Resolves when each check has taken its step.
   */
  async advance(): Promise<void> {
    const unchecked = all<{ project_id: string; lead_id: string }>(
      this.d.db,
      `SELECT project_id, lead_id FROM leads l WHERE gate = 'passed' AND status = 'open'
         AND NOT EXISTS (SELECT 1 FROM lead_checks c WHERE c.project_id = l.project_id AND c.lead_id = l.lead_id)
       ORDER BY received_at, lead_id`,
    );
    for (const u of unchecked) {
      const lead = this.d.store.leads.get(u.project_id, u.lead_id);
      if (lead) this.onLead(lead);
    }
    await Promise.all(this.d.store.leads.openChecks().map((check) => this.later(check.id)));
  }

  /** The plan a replay job carries, as its checker sent it; null for a job that replays none. */
  planOfJob(jobId: string): VerifyPlanV2 | null {
    return this.d.store.leads.planOfJob(jobId)?.plan ?? null;
  }

  private openCheckOf(lead: SentLead): StoredLeadCheck | null {
    const checks = this.d.store.leads.checksOf(lead.project_id, lead.lead_id);
    return checks.find((c) => c.state === 'requested' || c.state === 'running') ?? null;
  }

  private open(lead: SentLead): StoredLeadCheck {
    const { store } = this.d;
    const at = this.now();
    const check = this.d.db.transaction(() => {
      const opened = store.leads.openCheck(`chk_${ulid()}`, lead.project_id, lead.lead_id, at);
      store.leads.setStatus(lead.project_id, lead.lead_id, 'checking', null, at);
      return opened;
    })();
    void this.later(check.id);
    return check;
  }

  /**
   * One step of a check at a time: while a step runs (a checker that is slow to answer), a further pass waits for
   * that one and adds none. A step that throws is logged; the next pass tries again.
   */
  private later(checkId: string): Promise<void> {
    const running = this.chains.get(checkId);
    if (running) return running;
    const run = Promise.resolve()
      .then(() => this.step(checkId))
      .catch((e) => {
        this.d.log('error', 'a step of a lead check failed', { check_id: checkId, error: errorMessage(e) });
      });
    this.chains.set(checkId, run);
    void run.then(() => {
      if (this.chains.get(checkId) === run) this.chains.delete(checkId);
    });
    return run;
  }

  private async step(checkId: string): Promise<void> {
    const { store } = this.d;
    const check = this.openCheck(checkId);
    if (!check || this.stoppedAsHeld(check)) return;
    const of = this.d.checkers.forLead(check.project_id, check.lead_id);
    const plans = store.leads.plansOf(check.id);
    const last = plans.at(-1);
    if (!last) return this.planNext(check, of, plans);
    // A plan without a job: control stopped between storing the plan and queueing its replay.
    if (!last.job_id) return this.queue(check, last);
    const status = this.jobStatus(last.job_id);
    if (status !== null && !isTerminalJobStatus(status)) return;
    if (!last.job_end) store.leads.endPlanJob(last.job_id, this.now());
    return this.afterReplay(check, of, plans, last, status);
  }

  /** The replay job of the last plan has ended: the verdict is asked for, and what follows depends on the answer. */
  private async afterReplay(
    check: StoredLeadCheck,
    of: CheckerOf,
    plans: readonly StoredLeadPlan[],
    last: StoredLeadPlan,
    jobEnd: JobStatus | null,
  ): Promise<void> {
    const answer = await of.leads.verdict(check.project_id, last.plan_id);
    if (answer.known) return this.judge(check.id, answer.value);
    // A checker that could not be reached is asked again on the next pass, for as long as it takes.
    if (answer.reason === 'infra') return this.wait(check.id, answer);
    // The replay did not run to its end and the checker has no verdict from what it got: nothing more will come of
    // this check. It stops with the reason, the lead is open again, and a person can ask for another check.
    if (jobEnd !== 'completed') {
      // What the job did record may still be on its way: the checker is asked again once it has all of it.
      if (jobEnd && last.job_id && !this.delivered(last.job_id)) return this.wait(check.id, answer);
      const how = jobEnd ? `ended ${jobEnd}` : 'is gone';
      return this.stop(check, `the replay job ${how} and the checker has no verdict (${reasonText(answer)})`);
    }
    this.wait(check.id, answer);
    // No verdict yet from a checker that answered. Once it has every record of the replay it may want another plan
    // replayed first; until then it is still reading, and asking for a plan would start a replay nobody needs.
    if (last.job_id && this.delivered(last.job_id)) await this.planNext(check, of, plans);
  }

  /** Whether the checker has every record of a job. Only the records of engine jobs are sent anywhere. */
  private delivered(jobId: string): boolean {
    return this.d.store.records.streamsOfJob(jobId).every((s) => s.checker !== 'engine' || s.forwarded_no >= s.records - 1);
  }

  /** Asks the checker for the plan to replay next. A plan this check already has means: nothing new to replay. */
  private async planNext(check: StoredLeadCheck, of: CheckerOf, had: readonly StoredLeadPlan[]): Promise<void> {
    const { store } = this.d;
    // The gate is read right before the checker is asked and again after its answer: the lead may be sent again
    // while control waits.
    const before = this.openCheck(check.id);
    if (!before || this.stoppedAsHeld(before)) return;
    const planned = await of.leads.verify(check.project_id, check.lead_id);
    const now = this.openCheck(check.id);
    if (!now || this.stoppedAsHeld(now)) return;
    if (!planned.known) {
      // With a replay behind it, the check waits for its verdict, and that reason is the one kept.
      if (had.length === 0) this.wait(check.id, planned);
      return;
    }
    const plan = planned.value;
    if (had.some((p) => p.plan_id === plan.plan_id)) return;
    const other = store.leads.plan(check.project_id, plan.plan_id);
    const otherLead = other ? (store.leads.check(other.check_id)?.lead_id ?? null) : null;
    if (plan.lead_id !== check.lead_id || (other && otherLead !== check.lead_id)) {
      const why = plan.lead_id !== check.lead_id ? `a plan for the lead ${plan.lead_id}` : 'a plan of the check of another lead';
      this.d.log('error', 'the checker answered the check of a lead with a plan that is not its own: not replayed', {
        check_id: check.id,
        lead_id: check.lead_id,
        plan_id: plan.plan_id,
      });
      this.wait(check.id, unknown('not_applicable', `the checker answered with ${why}`));
      return;
    }
    if (other) {
      // The plan of an earlier check of this lead: the checker has nothing new to replay, so this check is answered
      // by the verdict of that plan, as sent, and the plan is not replayed again. With no verdict for it and its
      // replay over, nothing more can come: the check stops with the reason.
      const answer = await of.leads.verdict(check.project_id, plan.plan_id);
      if (answer.known) return this.judge(check.id, answer.value);
      // Its replay never ran to an end of its own (cancelled, or never queued): it is replayed now, for this check.
      const ran = other.job_id ? this.jobStatus(other.job_id) : null;
      if (ran === null || ran === 'cancelled') return this.queue(check, other);
      const over = !other.job_id || other.job_end !== null || isTerminalJobStatus(this.jobStatus(other.job_id) ?? 'failed');
      if (answer.reason === 'infra' || !over || (other.job_id && !this.delivered(other.job_id))) return this.wait(check.id, answer);
      const still = this.openCheck(check.id);
      if (still) this.stop(still, `the checker has no new plan and no verdict for the plan ${plan.plan_id} (${reasonText(answer)})`);
      return;
    }
    const stored = store.leads.addPlan(check.id, plan, this.now());
    this.queue(check, stored);
  }

  /**
   * A lead that is held now is not checked: its open check stops, whatever it was waiting for. The same for a lead
   * that was closed or dismissed while its check ran (it came from an app instance that failed a check, or a person
   * dismissed it): nothing more is replayed for it, and it stays as it is.
   */
  private stoppedAsHeld(check: StoredLeadCheck): boolean {
    const lead = this.d.store.leads.get(check.project_id, check.lead_id);
    if (lead?.status === 'closed' || lead?.status === 'dismissed') {
      this.stop(check, `the lead is ${lead.status}${lead.status_reason ? ` (${lead.status_reason})` : ''}: it is not checked`);
      return true;
    }
    const gate = lead?.lead.gate;
    if (gate?.type !== 'held') return false;
    this.stop(check, `${HELD} (${gate.reason})`);
    return true;
  }

  /** Cancels the replay jobs of a check that no agent has taken yet. Inside a transaction; the caller publishes. */
  private cancelQueued(check: StoredLeadCheck, why: string, at: string): Job[] {
    const { store } = this.d;
    const cancelled: Job[] = [];
    for (const plan of store.leads.plansOf(check.id)) {
      if (!plan.job_id || plan.job_end || this.jobStatus(plan.job_id) !== 'queued') continue;
      const job: Job = { ...store.job(plan.job_id), status: 'cancelled', ended_at: at, outcome_summary: why };
      store.putJob(job);
      store.leads.endPlanJob(job.id, at);
      cancelled.push(job);
    }
    return cancelled;
  }

  /** Stops a check without a verdict. The lead is open again, with why; a replay nobody has taken is cancelled. */
  private stop(check: StoredLeadCheck, why: string): void {
    const { store } = this.d;
    const at = this.now();
    const cancelled = this.d.db.transaction(() => {
      store.leads.stopCheck(check.id, at);
      if (store.leads.get(check.project_id, check.lead_id)?.status === 'checking')
        store.leads.setStatus(check.project_id, check.lead_id, 'open', why, at);
      return this.cancelQueued(check, why, at);
    })();
    for (const job of cancelled) this.d.bus.publish(job.project_id, { type: 'job.updated', job });
    this.d.log('warn', 'a lead check stopped without a verdict', { check_id: check.id, lead_id: check.lead_id, reason: why });
  }

  /** One replay job for the plan: an ordinary queued repro job of no run and no finding, placed like any other. */
  private queue(check: StoredLeadCheck, plan: StoredLeadPlan): void {
    const { store } = this.d;
    const persona = checkPersona(this.d.store, this.d.db, check);
    if (!persona) {
      this.wait(check.id, unknown('not_applicable', 'the project has no persona to replay the plan as'));
      return;
    }
    const t = this.d.clock.now();
    const job: Job = {
      id: newId('job', t.getTime()),
      project_id: check.project_id,
      run_id: null,
      kind: 'repro',
      persona_id: persona,
      mode: null,
      finding_id: null,
      agent_id: null,
      status: 'queued',
      created_at: t.toISOString(),
      started_at: null,
      ended_at: null,
      outcome_summary: null,
    };
    this.d.db.transaction(() => {
      store.putJob(job);
      store.leads.setPlanJob(check.project_id, plan.plan_id, job.id);
    })();
    this.d.bus.publish(job.project_id, { type: 'job.updated', job });
  }

  /** Stores the verdict as sent; the lead takes its status one to one. */
  private judge(checkId: string, verdict: SentVerdict): void {
    const { store } = this.d;
    const check = this.openCheck(checkId);
    if (!check) return;
    if (verdict.lead_id !== check.lead_id) {
      this.d.log('error', 'the checker answered the check of a lead with the verdict of another lead: not stored', {
        check_id: check.id,
        lead_id: check.lead_id,
        verdict_lead_id: verdict.lead_id,
      });
      this.wait(check.id, unknown('not_applicable', `the checker answered with the verdict of the lead ${verdict.lead_id}`));
      return;
    }
    const at = this.now();
    const result = verdict.verdict;
    this.d.db.transaction(() => {
      store.leads.judge(check.id, verdict, at);
      // A lead a person set aside while it was checked stays set aside; its verdict is kept on the check.
      if (store.leads.get(check.project_id, check.lead_id)?.status !== 'checking') return;
      const reason = result.type === 'could_not_check' ? reasonText(result.reason) : null;
      store.leads.setStatus(check.project_id, check.lead_id, STATUS_OF[result.type], reason, at);
    })();
  }

  private wait(checkId: string, why: Unknown): void {
    const check = this.openCheck(checkId);
    if (!check || JSON.stringify(check.waiting) === JSON.stringify(why)) return;
    this.d.store.leads.setWaiting(checkId, why, this.now());
  }

  private openCheck(checkId: string): StoredLeadCheck | null {
    const check = this.d.store.leads.check(checkId);
    return check && (check.state === 'requested' || check.state === 'running') ? check : null;
  }

  private jobStatus(jobId: string): JobStatus | null {
    return one<{ status: JobStatus }>(this.d.db, 'SELECT status FROM jobs WHERE id = ?', jobId)?.status ?? null;
  }

  private now(): string {
    return this.d.clock.now().toISOString();
  }
}

const perControl = new WeakMap<object, LeadChecks>();

/** Control wires the module to the checker seam: leads that passed the gate are checked, and open checks move on. */
export function register(host: CheckerHost): void {
  const checks = new LeadChecks(host);
  perControl.set(host, checks);
  const sent = sentLeads(host);
  if (!sent) throw new Error('the lead checks are wired after the leads as sent (engine/leads.ts)');
  sent.listen((lead) => checks.onLead(lead));
  host.every('engine.lead_checks', LEAD_CHECKS_EVERY_MS, () => checks.advance());
}

/** The lead checks of the control this host belongs to; null before control wired the module. */
export function leadChecks(host: object): LeadChecks | null {
  return perControl.get(host) ?? null;
}
