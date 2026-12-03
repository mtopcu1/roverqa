// The findings flow (spec §9 + §22), plugged into `Findings` as its FindingsFlow:
//
//   suspect ─► known limit? ─► sighting of a finding already found (active, retryable, confirmed or filed)? joins its
//     cluster as an occurrence, no verification of its own ─► layered verification on fresh apps (repro-layers.ts):
//     layer 1 direct, layer 2 recorded cause, layer 3 inferred cause, the full recorded path last
//     ─► reproduced (≥ confirm_min at one layer) ─► dedupe ─► confirmed ─► (auto-)file: evidence branch + issue
//     ─► flaky (some, fewer); not_reproduced (reached the trigger, no symptom); inconclusive (never got there):
//        all retried later, dropped after the policy's rounds
//
// Verification jobs are ordinary queued repro jobs (kind 'repro', no run). Runs asks `reproAssignment()` for the plan
// when it hands a job to an agent, so the path is built from the current map right before it runs. The verdict is
// taken when the layers reach one (job.updated events, repro.analysis messages).

import type {
  Finding,
  FindingSighting,
  FindingsPolicy,
  Job,
  JobAssignment,
  ProjectConfig,
  ReproAnalysisRequest,
  ReproAnalysisResult,
  ReproAttempt,
} from '@roverqa/shared';
import { errorMessage, isTerminalJobStatus } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { Embedder } from '../embedder/index.js';
import { reportViewOfBefore } from '../engine/stored-before.js';
import type { EventBus } from '../events.js';
import { CREATE_ISSUE_BUTTON, GITHUB_SETTINGS } from '../github/errors.js';
import { INTENDED_LABEL } from '../github/evidence.js';
import type { IssueFiler } from '../github/filer.js';
import type { MapLookups } from '../map/provider.js';
import { keptFromBefore } from '../memory/reset.js';
import type { JobQueue } from '../runs/job-queue.js';
import { findingFromRow } from '../store/findings.js';
import type { RawStore } from '../store/raw.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError } from '../util/errors.js';
import { TERMINAL_JOB_SQL } from '../util/job-status.js';
import { CLUSTER_STATUSES, DEDUPE_TARGET_STATUSES, Dedupe, type DedupeMatch } from './dedupe.js';
import { type Findings, type FindingsFlow, NOT_OF_LEAD } from './findings.js';
import { issueContext } from './issue-context.js';
import { matchKnownLimit } from './known-limits.js';
import { replayVerdict } from './replay-verdict.js';
import { backfillSelection, type ReproLayers, type ReproMap } from './repro-layers.js';
import { buildReproPath, phashLookup, sessionSteps } from './repro-plan.js';
import { confirmNeed } from './timing.js';
import { LayeredVerification, layeredVerification, type VerificationEngine, type VerificationEngineFactory } from './verification.js';
import type { VerificationReport } from './verification-report.js';

type ReproPlan = NonNullable<JobAssignment['repro']>;
export interface IssueSyncResult {
  checked: number;
  intended: number;
  finished: number;
  errors: { finding_id: string; message: string }[];
}

export interface FlowDeps {
  db: Db;
  clock: Clock;
  bus: EventBus;
  store: RawStore;
  findings: Findings;
  /** The map: routes for repro paths, and the screens dedupe, issues and the repro analysis name. */
  map: ReproMap & Pick<MapLookups, 'screensWithKey'>;
  embedder: Embedder;
  policy: () => FindingsPolicy;
  filer: IssueFiler;
  /** The repro jobs of the verification: queued, cancelled and placed only through it (runs/job-queue.ts). */
  jobs: JobQueue;
  /** The verification engine (verification.ts); the layered one by default. */
  engine?: VerificationEngineFactory;
  log?: (level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) => void;
}

const RETRYABLE = ['flaky', 'not_reproduced', 'unconfirmed', 'inconclusive'] as const;
/** reconcile leaves a finding alone this long after its last change (a verification may still be starting). */
export const RECONCILE_GRACE_MS = 10 * 60_000;
/** Auto-filing tries a confirmed finding this many times when GitHub fails for a while. */
export const AUTO_FILE_ATTEMPTS = 5;
/** Wait after failed auto-file attempt `n` (1-based): 10 min, then doubled. */
const autoFileWaitMs = (n: number) => RECONCILE_GRACE_MS * 2 ** (n - 1);

/**
 * A filing failure that may clear by itself: GitHub 5xx or 429, a 403 rate limit, or no network. A bad token, no
 * access or no repository won't, so those aren't retried.
 */
export function transientFilingError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const status = (e as { details?: { github_status?: unknown } }).details?.github_status;
  if (typeof status === 'number') return status >= 500 || status === 429 || (status === 403 && /rate limit/i.test(e.message));
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  return /can't reach api\.github\.com|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i.test(e.message);
}

export class FindingsPipeline implements FindingsFlow {
  readonly dedupe: Dedupe;
  /** Verifies the leads: control asks it, never ReproLayers, for anything about a verification. */
  readonly engine: VerificationEngine;
  private subscribed = new Set<string>();
  /** Serialises flow work per finding (events can arrive back to back); an entry lives while work is queued. */
  private chains = new Map<string, Promise<unknown>>();
  /** The last error from handling the end of a finding's repro job (kept until it is handled or the verification ends). */
  private handlingErrors = new Map<string, string>();

  constructor(private readonly d: FlowDeps) {
    this.dedupe = new Dedupe(d.db, d.map, d.embedder);
    this.engine = (d.engine ?? layeredVerification)({
      db: d.db,
      clock: d.clock,
      bus: d.bus,
      store: d.store,
      findings: d.findings,
      map: d.map,
      policy: d.policy,
      jobs: d.jobs,
      ...(d.log ? { log: d.log } : {}),
      // A filed finding's issue follows the analysis: same issue, shorter steps (docs/issue-format.md).
      onDone: (f) => this.serial(f.id, () => this.updateIssueRepro(f.id)),
      onVerdict: (id) => this.serial(id, () => this.applyVerdict(id)),
    });
    for (const p of all<Pick<RowOf<'projects'>, 'id'>>(d.db, 'SELECT id FROM projects')) this.watch(p.id as string);
  }

  /** What every view shows of a finding's verification: the report stored for a finding verified before, else the engine's. */
  report(f: Finding): VerificationReport {
    return reportViewOfBefore(this.d.db, f) ?? this.engine.report(f);
  }

  /** The default engine's layers (tests reach into them); a throw with any other engine. */
  get layers(): ReproLayers {
    if (this.engine instanceof LayeredVerification) return this.engine.layers;
    throw new Error('the verification engine is not the layered one');
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(level, msg, extra);
  }

  private get f() {
    return this.d.findings;
  }

  private serial<T>(findingId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(findingId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.chains.set(findingId, tail);
    // Forget the finding once its last queued work is done, so the map does not grow with every finding ever seen.
    void tail.then(() => {
      if (this.chains.get(findingId) === tail) this.chains.delete(findingId);
    });
    return next;
  }

  /** Listen for repro job updates of a project. */
  private watch(projectId: string): void {
    if (this.subscribed.has(projectId)) return;
    this.subscribed.add(projectId);
    this.d.jobs.onReproJob(projectId, (job) => {
      void this.serial(job.finding_id!, () => this.onReproJob(job)).then(
        () => this.handlingErrors.delete(job.finding_id!),
        (err) => this.handlingFailed(job, err),
      );
    });
  }

  // ------------------------------------------------------------------------------------------ FindingsFlow

  onSuspect(finding: Finding, sightingOf: string | null = null): Promise<void> {
    return this.serial(finding.id, () => this.triage(finding, sightingOf));
  }

  onReproRequested(finding: Finding): Promise<void> {
    return this.serial(finding.id, async () => {
      await this.startVerification(this.f.get(finding.id));
    });
  }

  onDismissed(finding: Finding): Promise<void> {
    return this.serial(finding.id, async () => {
      const f = this.f.get(finding.id);
      this.engine.stop(f.id, `verification stopped: the finding was set to ${f.status} by a user`);
    });
  }

  async onReproResult(finding: Finding, _attempt: ReproAttempt): Promise<void> {
    await this.serial(finding.id, async () => {
      const cur = this.f.get(finding.id);
      if (cur.status === 'repro_queued' && !this.kept(cur.id))
        this.f.transition(cur.id, 'repro_running', 'control', 'first repro attempt arrived');
    });
  }

  fileIssue(finding: Finding, note: string | null): Promise<Finding> {
    return this.serial(finding.id, () => this.file(finding.id, note));
  }

  /**
   * Unmerge: the user says a clustered finding is a different bug. It leaves the cluster (the head loses its sighting
   * and one occurrence), remembers the head so dedupe never clusters the pair again, and is verified on its own.
   */
  unmerge(finding: Finding, note: string | null): Promise<Finding> {
    return this.serial(finding.id, async () => {
      const f = this.f.get(finding.id);
      if (f.status !== 'duplicate' || !f.duplicate_of)
        throw new ControlError('conflict', `finding ${f.id} is ${f.status}; only a finding merged into a cluster can be unmerged`);
      const root = this.dedupe.root(f.duplicate_of);
      await this.serial(root, async () => {
        const head = this.f.get(root);
        const sightings = (head.sightings ?? []).filter((s) => s.finding_id !== f.id);
        this.f.patch(root, {
          occurrences: Math.max(1, (head.occurrences ?? 1) - 1),
          sightings: sightings.length > 1 ? sightings : [],
          ...(head.path_source === f.id ? { path_source: null } : {}),
        });
      });
      this.f.patch(f.id, { duplicate_of: null, unmerged_from: [...new Set([...(f.unmerged_from ?? []), root])] });
      this.f.transition(f.id, 'repro_queued', 'user', note?.trim() || `unmerged from ${root}: a different bug`);
      await this.startVerification(this.f.get(f.id));
      return this.f.get(f.id);
    });
  }

  analyzeRepro(finding: Finding): Promise<Finding> {
    return this.serial(finding.id, async () => {
      this.engine.minimise(finding.id, true);
      return this.f.get(finding.id);
    });
  }

  /**
   * Backfill: start the analysis for every confirmed or filed finding of the project that has none yet (findings from
   * before the upgrade). Returns at once; each analysis runs in the background with the same jobs and caps as a new
   * finding's.
   */
  backfillReproAnalysis(projectId: string): { project_id: string; started: string[]; skipped: number } {
    if (!this.d.policy().repro_layers.enabled) {
      throw new ControlError('conflict', 'the repro cause analysis is turned off (findings.repro_layers.enabled)');
    }
    const rows = all<RowOf<'findings'>>(
      this.d.db,
      "SELECT * FROM findings WHERE project_id = ? AND status IN ('confirmed', 'filed')",
      projectId,
    );
    const { start, skipped } = backfillSelection(rows.map((r) => findingFromRow(this.d.db, r)));
    this.watch(projectId);
    for (const f of start) {
      void this.serial(f.id, async () => {
        try {
          this.engine.minimise(f.id, true);
        } catch (err) {
          // The finding changed in the meantime (dismissed, already analysing): nothing to backfill.
          this.log('warn', 'repro analysis backfill skipped a finding', { finding_id: f.id, error: String(err) });
        }
      });
    }
    this.log('info', 'repro analysis backfill started', { project_id: projectId, started: start.length, skipped });
    return { project_id: projectId, started: start.map((f) => f.id), skipped };
  }

  isLayerJob(jobId: string): boolean {
    return this.engine.owns(jobId) !== null;
  }

  /** A `repro.analysis` message from an agent (the brain's candidates for layer 2 or 3). */
  async onReproAnalysis(r: ReproAnalysisResult): Promise<void> {
    await this.serial(r.finding_id, async () => {
      this.engine.onAnalysis(r);
      await this.applyVerdict(r.finding_id);
    });
  }

  /** The analysis request of a layer-2/3 analysis job, for its JobAssignment (null for every other job). */
  reproAnalysis(job: Job): ReproAnalysisRequest | null {
    return this.engine.analysisRequest(job);
  }

  /** A repro job's share of its JobAssignment: the repro plan, the analysis request and, for the check of a lead, its plan. */
  jobAssignment(job: Job): Pick<JobAssignment, 'repro' | 'repro_analysis' | 'plan'> {
    // The replay job of a lead's check carries the plan as its checker sent it (store/leads.ts).
    const plan = this.d.store.leads.planOfJob(job.id)?.plan;
    return {
      repro: this.reproAssignment(job),
      repro_analysis: this.reproAnalysis(job),
      ...(plan ? { plan } : {}),
    };
  }

  // ------------------------------------------------------------------------------------------ steps

  private async triage(finding: Finding, sightingOf: string | null): Promise<void> {
    const project = this.d.store.project(finding.project_id);
    this.watch(project.id);
    const policy = this.d.policy();
    const limit = await matchKnownLimit(this.d.embedder, project.known_limits, finding, policy.known_limit_threshold);
    if (limit) {
      this.f.transition(
        finding.id,
        'known_limit',
        'control',
        `matches known limit "${limit.limit}" (${limit.method}, ${limit.score.toFixed(2)})`,
      );
      return;
    }
    // Cluster before any verification job: a sighting of a finding already found is verified with it, once. An engine
    // lead whose lead group has an open finding is a sighting of it (`sightingOf`), whatever the wording.
    await this.dedupe.index(finding);
    const dup =
      this.dedupe.head(sightingOf, CLUSTER_STATUSES) ??
      (await this.dedupe.find(finding, policy.dedupe_threshold, (id) => this.f.get(id), CLUSTER_STATUSES));
    if (dup) {
      await this.joinCluster(finding.id, dup);
      return;
    }
    await this.startVerification(finding);
  }

  /**
   * Start the layered verification of a finding: the full recorded path is stored for display (the safety net), the
   * finding moves to repro_queued and layer 1 is queued (or, with the layers off, the full path).
   */
  private async startVerification(finding: Finding): Promise<void> {
    if (this.kept(finding.id)) return;
    // The verdict comes in through the project's job.updated events. A project created after control started (or a
    // finding retried or unmerged before anything else of its project was triaged) has no subscription yet.
    this.watch(finding.project_id);
    let f = finding;
    if (f.repro_path.length === 0) {
      let path = buildReproPath(sessionSteps(this.d.db, f.reported_session_id, f.reported_step_id), this.d.map, phashLookup(this.d.map));
      if (path.length === 0)
        path = [
          {
            instruction: f.reported_steps,
            transition_id: null,
            expected_screen_id: f.screen_id,
            trigger: true,
            source_step_id: null,
            actions: [],
            expected_after: null,
          },
        ];
      f = this.f.patch(f.id, { repro_path: path });
    }
    if (f.status !== 'repro_queued') f = this.f.transition(f.id, 'repro_queued', 'control', null);
    this.f.patch(f.id, { reproRounds: this.f.reproRounds(f.id) + 1 });
    this.engine.verify(f.id);
    this.log('info', 'verification queued', { finding_id: f.id, round: this.f.reproRounds(f.id) });
    await this.applyVerdict(f.id);
  }

  /** The repro plan for a repro job's JobAssignment, built now from the current map (the engine's). */
  reproAssignment(job: Job): ReproPlan | null {
    return this.engine.plan(job);
  }

  /**
   * Handling a repro job's end threw. Nothing of it was kept (ReproLayers handles a job end in one transaction), so
   * reconcile handles the job again; the error is kept so a verification that never gets past it ends with it.
   */
  private handlingFailed(job: Job, err: unknown): void {
    const error = `handling the end of repro job ${job.id} failed: ${String(err)}`;
    if (job.finding_id) this.handlingErrors.set(job.finding_id, error);
    this.log('error', 'repro job handling failed', { job_id: job.id, finding_id: job.finding_id, error: String(err) });
  }

  private async onReproJob(job: Job): Promise<void> {
    const f = this.f.get(job.finding_id!);
    if (this.kept(f.id)) return;
    if (['starting', 'running'].includes(job.status) && f.status === 'repro_queued') {
      this.f.transition(f.id, 'repro_running', 'control', `repro job ${job.id} started`);
    }
    if (this.engine.owns(job.id)) {
      this.engine.onJob(job);
      await this.applyVerdict(f.id);
      return;
    }
    if (!isTerminalJobStatus(job.status)) return;
    await this.conclude(f.id, job);
  }

  /**
   * Move the finding with the verification's verdict, if the layers reached one. The move and clearing the stored
   * verdict are one transaction: a throw or a crash before it leaves the verdict stored, and reconcile applies it.
   */
  private async applyVerdict(findingId: string): Promise<void> {
    const v = this.engine.verdict(findingId);
    if (!v) return;
    let f = this.f.get(findingId);
    // The one place a verdict moves a finding. A finding kept from before the reset takes none: it is read only.
    if ((f.status !== 'repro_queued' && f.status !== 'repro_running') || this.kept(f.id)) {
      this.engine.clearVerdict(f.id);
      return;
    }
    this.d.db.transaction(() => {
      if (f.status === 'repro_queued') f = this.f.transition(f.id, 'repro_running', 'control', null);
      if (v.status === 'inconclusive') this.f.transition(f.id, 'inconclusive', 'control', v.summary, v.reason);
      else this.f.transition(f.id, v.status, 'control', v.summary);
      this.engine.clearVerdict(f.id);
    })();
    if (v.status === 'reproduced') await this.confirmReproduced(f.id);
  }

  /**
   * Verdict of a repro job queued before the layers were the repro (an upgrade with jobs in flight): reproduced
   * (≥ confirm_min), flaky (≥ 1), not_reproduced (reached the trigger, no symptom), inconclusive (never got there).
   */
  async conclude(findingId: string, job: Job): Promise<void> {
    let f = this.f.get(findingId);
    if ((f.status !== 'repro_queued' && f.status !== 'repro_running') || this.kept(f.id)) return;
    if (f.status === 'repro_queued') f = this.f.transition(f.id, 'repro_running', 'control', null);
    const policy = this.d.policy();
    const attempts = f.repro_attempts.filter((a) => a.job_id === job.id);
    const v = replayVerdict(
      attempts.map((a) => ({ outcome: a.outcome, reason: a.reason ?? null })),
      confirmNeed(f, policy.repro_confirm_min, policy.repro_attempts),
    );
    const summary = `${v.reproduced}/${v.attempts} attempts reproduced${v.attempts > v.reached ? `, ${v.attempts - v.reached} did not reach the trigger` : ''}`;
    if (v.status === 'error') {
      const reason = `repro job ${job.status} without finished attempts${job.outcome_summary ? `: ${job.outcome_summary}` : ''}`;
      this.f.transition(f.id, 'inconclusive', 'control', reason, reason);
    } else if (v.status === 'inconclusive') {
      this.f.transition(f.id, 'inconclusive', 'control', v.reason, v.reason);
    } else if (v.status === 'reproduced') {
      this.f.transition(f.id, 'reproduced', 'control', summary);
      await this.confirmReproduced(f.id);
    } else {
      this.f.transition(f.id, v.status === 'partial' ? 'flaky' : 'not_reproduced', 'control', summary);
    }
  }

  /**
   * File a confirmed finding automatically? The run it was found in decides (Launch sheet, `Run.file_issues`); without
   * a choice there (null, or a finding outside a run) the project's `github.auto_file`. Never without a repository.
   */
  private autoFile(f: Finding): { file: true } | { file: false; why: string } {
    const project = this.d.store.project(f.project_id);
    if (!project.github) return { file: false, why: `no GitHub repository is connected (${GITHUB_SETTINGS})` };
    const run = one<{ file_issues: number | null }>(
      this.d.db,
      'SELECT r.file_issues FROM sessions s JOIN jobs j ON j.id = s.job_id JOIN runs r ON r.id = j.run_id WHERE s.id = ?',
      f.reported_session_id,
    );
    if (run && run.file_issues !== null)
      return run.file_issues === 1 ? { file: true } : { file: false, why: 'the run was launched with "File issues" off' };
    return project.github.auto_file ? { file: true } : { file: false, why: `auto-file is off for this project (${GITHUB_SETTINGS})` };
  }

  /**
   * The steps after "reproduced" (dedupe, confirm, auto-file). A throw there (an embedder outage) is recorded on the
   * finding's history; it stays reproduced and the sweep runs the steps again (reconcile).
   */
  private async confirmReproduced(id: string): Promise<void> {
    try {
      await this.afterReproduced(id);
    } catch (e) {
      const note = `confirmation step failed: ${errorMessage(e)}; the sweep retries it`;
      this.log('warn', 'confirmation of a reproduced finding failed; the sweep retries it', { finding_id: id, error: String(e) });
      this.f.note(id, 'control', note);
    }
  }

  /**
   * Auto-file a confirmed finding. A failure never throws: it is a note on the finding's history. A temporary one
   * (GitHub 5xx or 429, a rate limit, no network) is retried by the sweep after 10 min, then 20, 40, … up to
   * AUTO_FILE_ATTEMPTS attempts; a lasting one (token, access, no repo) says what to fix and is not retried.
   */
  private async autoFileAttempt(id: string, attempt: number): Promise<void> {
    try {
      await this.file(id, null);
    } catch (e) {
      const msg = errorMessage(e);
      this.log('warn', 'auto-filing failed; the finding stays confirmed', { finding_id: id, attempt, error: msg });
      let note: string;
      if (!transientFilingError(e)) note = `issue filing failed: ${msg}; fix it, then use ${CREATE_ISSUE_BUTTON}`;
      else if (attempt >= AUTO_FILE_ATTEMPTS)
        note = `issue filing failed (attempt ${attempt} of ${AUTO_FILE_ATTEMPTS}): ${msg}; no more automatic retries: use ${CREATE_ISSUE_BUTTON}`;
      else
        note = `issue filing failed (attempt ${attempt} of ${AUTO_FILE_ATTEMPTS}): ${msg}; the sweep retries it in ${autoFileWaitMs(attempt) / 60_000} min`;
      this.f.note(id, 'control', note);
    }
  }

  /** The sweep's part of auto-filing: retry confirmed findings whose last auto-file attempt failed for a while. */
  private async retryAutoFiling(): Promise<void> {
    const now = this.d.clock.now().getTime();
    for (const r of all<{ id: string }>(this.d.db, "SELECT id FROM findings WHERE status = 'confirmed' AND issue_json IS NULL")) {
      try {
        await this.serial(r.id, async () => {
          const f = this.f.get(r.id);
          if (f.status !== 'confirmed' || f.issue || !this.autoFile(f).file) return;
          const last = [...f.history].reverse().find((h) => h.note?.startsWith('issue filing failed'));
          const m = last?.note?.match(/^issue filing failed \(attempt (\d+) of \d+\).*the sweep retries it/);
          if (!last || !m) return;
          const attempt = Number(m[1]);
          if (attempt >= AUTO_FILE_ATTEMPTS || now < Date.parse(last.at) + autoFileWaitMs(attempt)) return;
          await this.autoFileAttempt(f.id, attempt + 1);
        });
      } catch (e) {
        this.log('error', 'reconcile: retrying an issue filing failed', { finding_id: r.id, error: String(e) });
      }
    }
  }

  private async afterReproduced(id: string): Promise<void> {
    const f = this.f.get(id);
    const policy = this.d.policy();
    await this.dedupe.index(f);
    // A later report of the same bug may already be confirmed (or filed) when this earlier one reproduces.
    const dup = await this.dedupe.find(f, policy.dedupe_threshold, (x) => this.f.get(x), DEDUPE_TARGET_STATUSES, ['confirmed', 'filed']);
    if (dup) {
      await this.markDuplicate(f.id, dup.original_id, `${dup.rule}, ${dup.score.toFixed(3)}`, dup);
      return;
    }
    this.f.transition(f.id, 'confirmed', 'control', 'reproduced on a fresh app; no duplicate');
    const auto = this.autoFile(f);
    if (auto.file) await this.autoFileAttempt(f.id, 1);
    else this.f.note(f.id, 'control', `auto-file skipped: ${auto.why}; use ${CREATE_ISSUE_BUTTON}`);
    // The layers that verified it already found the shortest path; only a finding verified without them (an older
    // job in flight at an upgrade) is analysed now, after confirmation and filing.
    try {
      this.engine.minimise(f.id);
    } catch (e) {
      this.log('warn', 'repro cause analysis did not start', { finding_id: f.id, error: String(e) });
    }
  }

  /**
   * A new suspect is a sighting of a finding already found: it joins that finding's cluster (status duplicate, an
   * occurrence and a sighting on the head) and gets no verification of its own. A head that is waiting for a retry
   * after an inconclusive round is retried now, from the new sighting's recording.
   */
  private async joinCluster(id: string, m: DedupeMatch): Promise<void> {
    await this.markDuplicate(id, m.original_id, `${m.rule}, ${m.score.toFixed(3)}`, m);
    const root = this.dedupe.root(m.original_id);
    const head = this.f.get(root);
    if (head.status !== 'inconclusive' || this.kept(root)) return;
    if (this.f.reproRounds(root) >= this.d.policy().drop_after_unconfirmed_attempts) return;
    await this.serial(root, async () => {
      const cur = this.f.get(root);
      if (cur.status !== 'inconclusive') return;
      this.f.patch(root, { path_source: id });
      this.f.transition(root, 'repro_queued', 'control', `retry from a new sighting (${id})`);
      await this.startVerification(this.f.get(root));
    });
  }

  private async markDuplicate(id: string, originalId: string, why: string, m: DedupeMatch | null = null): Promise<void> {
    const root = this.dedupe.root(originalId);
    this.f.patch(id, { duplicate_of: root });
    // The head is read, commented on and written back on its own chain: two sightings arriving together would
    // otherwise both read the same head, post two seen-again comments past the throttle, and lose one occurrence.
    await this.serial(root, async () => {
      const original = this.f.get(root);
      const occurrences = (original.occurrences ?? 1) + 1;
      const dup = this.f.get(id);
      const sightings = original.sightings?.length ? [...original.sightings] : [sightingOf(original, 'first', null)];
      if (!sightings.some((s) => s.finding_id === id)) sightings.push(sightingOf(dup, m?.rule ?? 'semantic', m?.score ?? null));
      let issue = original.issue;
      if (issue) {
        try {
          issue = await this.d.filer.seenAgain(this.d.store.project(original.project_id), original, dup, this.d.policy());
        } catch (e) {
          this.log('warn', 'seen-again comment failed', { finding_id: root, error: String(e) });
          issue = { ...original.issue!, seen_again_count: original.issue!.seen_again_count + 1 };
        }
      }
      this.f.patch(root, { occurrences, sightings, ...(issue ? { issue } : {}) });
    });
    this.f.transition(id, 'duplicate', 'control', `duplicate of ${root} (${why})`);
  }

  private async file(id: string, note: string | null): Promise<Finding> {
    const f = this.f.get(id);
    if (f.status !== 'confirmed') throw new ControlError('conflict', `finding ${id} is ${f.status}; only confirmed findings can be filed`);
    const project: ProjectConfig = this.d.store.project(f.project_id);
    // The filer shows the engine's report: the verified short path when there is one, else only the steps that
    // changed something (F16), and the round that confirmed the finding.
    const link = await this.d.filer.file(project, f, note, {
      ...issueContext(this.d.db, this.d.map, project, f),
      report: this.report(f),
    });
    this.f.patch(id, { issue: link });
    return this.f.transition(id, 'filed', 'control', `issue #${link.number}`);
  }

  /** The repro cause analysis of a finding finished: bring its issue up to date (no-op when not filed). */
  private async updateIssueRepro(id: string): Promise<void> {
    const f = this.f.get(id);
    if (f.status !== 'filed' || !f.issue) return;
    const project = this.d.store.project(f.project_id);
    if (!project.github) return;
    const link = await this.d.filer.updateRepro(project, f, {
      ...issueContext(this.d.db, this.d.map, project, f),
      report: this.report(f),
    });
    if (link) this.f.patch(id, { issue: link });
  }

  /**
   * Read the issues of filed findings (docs/issue-format.md): `rover:intended` → `known_limit` and the title joins
   * the project's known limits; closed without it → `finished`. Runs periodically and when the dashboard refreshes.
   */
  async syncIssues(projectId: string): Promise<IssueSyncResult> {
    const out: IssueSyncResult = { checked: 0, intended: 0, finished: 0, errors: [] };
    const project = this.d.store.project(projectId);
    if (!project.github) return out;
    await this.d.filer.assertReady(project);
    const rows = all<Pick<RowOf<'findings'>, 'id'>>(
      this.d.db,
      "SELECT id FROM findings WHERE project_id = ? AND status = 'filed' AND issue_json IS NOT NULL ORDER BY updated_at",
      projectId,
    );
    for (const r of rows) {
      await this.serial(r.id, async () => {
        const f = this.f.get(r.id);
        if (f.status !== 'filed' || !f.issue) return;
        try {
          const gh = await this.d.filer.issueState(this.d.store.project(projectId), f.issue.number);
          out.checked++;
          this.f.patch(f.id, { issue: { ...f.issue, state: gh.state, labels: gh.labels, synced_at: this.d.clock.now().toISOString() } });
          if (gh.labels.includes(INTENDED_LABEL)) {
            const cur = this.d.store.project(projectId);
            if (!cur.known_limits.some((k) => k.trim().toLowerCase() === f.title.trim().toLowerCase()))
              this.d.store.putProject({ ...cur, known_limits: [...cur.known_limits, f.title.trim()] });
            this.f.transition(f.id, 'known_limit', 'user', `issue #${f.issue.number} labelled ${INTENDED_LABEL}`);
            out.intended++;
          } else if (gh.state === 'closed') {
            this.f.transition(f.id, 'finished', 'user', `issue #${f.issue.number} closed`);
            out.finished++;
          }
        } catch (e) {
          out.errors.push({ finding_id: f.id, message: errorMessage(e) });
        }
      });
    }
    if (out.errors.length) this.log('warn', 'issue sync had errors', { project_id: projectId, errors: out.errors.length });
    return out;
  }

  /** syncIssues for every project with a GitHub target. */
  async syncAllIssues(): Promise<void> {
    for (const p of this.d.store.projects()) {
      if (!p.github) continue;
      try {
        await this.syncIssues(p.id);
      } catch (e) {
        this.log('warn', 'issue sync skipped', { project_id: p.id, error: errorMessage(e) });
      }
    }
  }

  /**
   * Finish verifications left half-way by a throw or a restart (the sweep and startup run this):
   * 1. a layer repro job that ended while nobody handled its end is handled now;
   * 2. a stored verdict is applied;
   * 3. a finding left in `reproduced` (its confirmation step threw) runs that step again;
   * 4. a verifying finding with no repro job left and no verdict ends inconclusive, so the retry policy takes it;
   * 5. a confirmed finding whose auto-filing failed for a while (GitHub down, no network) is filed again.
   * Steps 3 and 4 wait RECONCILE_GRACE_MS after the finding's last change. One finding's failure does not stop the rest.
   */
  async reconcile(): Promise<void> {
    const cutoff = this.d.clock.now().getTime() - RECONCILE_GRACE_MS;
    const each = async (findingId: string, what: string, fn: () => Promise<void>) => {
      try {
        await this.serial(findingId, fn);
      } catch (e) {
        this.log('error', `reconcile: ${what} failed`, { finding_id: findingId, error: String(e) });
      }
    };
    for (const r of this.engine.unhandledJobs()) {
      const job = this.d.store.job(r.job_id);
      try {
        await this.serial(r.finding_id, () => this.onReproJob(job));
        this.handlingErrors.delete(r.finding_id);
      } catch (e) {
        this.handlingFailed(job, e);
      }
    }
    for (const r of all<{ id: string }>(this.d.db, 'SELECT id FROM findings WHERE pending_verdict_json IS NOT NULL'))
      await each(r.id, 'a stored verdict', () => this.applyVerdict(r.id));
    for (const r of all<Pick<RowOf<'findings'>, 'id' | 'updated_at'>>(
      this.d.db,
      `SELECT id, updated_at FROM findings f WHERE status = 'reproduced' AND ${NOT_OF_LEAD}`,
    )) {
      if (Date.parse(r.updated_at) > cutoff) continue;
      await each(r.id, 'confirming a reproduced finding', async () => {
        if (this.f.get(r.id).status === 'reproduced' && !this.kept(r.id)) await this.confirmReproduced(r.id);
      });
    }
    const orphans = all<Pick<RowOf<'findings'>, 'id' | 'updated_at'>>(
      this.d.db,
      `SELECT f.id, f.updated_at FROM findings f
       WHERE f.status IN ('repro_queued', 'repro_running') AND f.pending_verdict_json IS NULL
         AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.finding_id = f.id AND j.kind = 'repro'
                         AND j.status NOT IN ${TERMINAL_JOB_SQL})`,
    );
    for (const r of orphans) {
      if (Date.parse(r.updated_at) > cutoff) continue;
      await each(r.id, 'a verification without a job', async () => {
        let f = this.f.get(r.id);
        if (f.status !== 'repro_queued' && f.status !== 'repro_running') return;
        if (this.engine.verdict(f.id) || this.liveReproJob(f.id) || this.kept(f.id)) return;
        const error = this.handlingErrors.get(f.id);
        const reason = error
          ? `verification failed: ${error}; the retry policy tries again`
          : 'verification lost: no repro job is running and no verdict was stored; the retry policy tries again';
        // The analysis ends with the verification (its unhandled jobs are closed), so it never shows as running.
        this.d.db.transaction(() => {
          this.engine.stop(f.id, reason);
          if (f.status === 'repro_queued') f = this.f.transition(f.id, 'repro_running', 'control', null);
          this.f.transition(f.id, 'inconclusive', 'control', reason, reason);
        })();
        this.handlingErrors.delete(f.id);
      });
    }
    await this.retryAutoFiling();
  }

  /**
   * The finding is kept from before the memory of its project was reset (memory/reset.ts): it is read only. Nothing
   * here verifies it again, retries it or moves it with a verdict, whatever a job from before the reset still says.
   */
  private kept(findingId: string): boolean {
    return keptFromBefore(this.d.db, findingId);
  }

  private liveReproJob(findingId: string): boolean {
    return !!one(this.d.db, `SELECT 1 FROM jobs WHERE finding_id = ? AND kind = 'repro' AND status NOT IN ${TERMINAL_JOB_SQL}`, findingId);
  }

  /** Retry policy (decision F3): retry flaky/not_reproduced after the wait, drop after the policy's rounds. */
  async sweep(): Promise<void> {
    await this.reconcile();
    const policy = this.d.policy();
    const cutoff = this.d.clock.now().getTime() - policy.retry_unconfirmed_after_hours * 3_600_000;
    // The wait counts from the verdict (the move into the current status), not from the row's last change: a new
    // sighting joining the cluster, an issue comment or a patch would otherwise push the retry back every time.
    const rows = all<{ id: string; since: string }>(
      this.d.db,
      `SELECT f.id, COALESCE(
           (SELECT MAX(e.at) FROM finding_events e WHERE e.finding_id = f.id AND e.to_status = f.status), f.updated_at
         ) AS since
         FROM findings f WHERE f.status IN (${RETRYABLE.map(() => '?').join(',')}) AND ${NOT_OF_LEAD} ORDER BY since, f.id`,
      ...RETRYABLE,
    );
    for (const r of rows) {
      if (Date.parse(r.since) > cutoff) continue;
      await this.serial(r.id, async () => {
        const f = this.f.get(r.id);
        if (!(RETRYABLE as readonly string[]).includes(f.status) || this.kept(f.id)) return;
        if (this.f.reproRounds(f.id) >= policy.drop_after_unconfirmed_attempts) {
          this.f.transition(f.id, 'dropped', 'control', `not confirmed after ${this.f.reproRounds(f.id)} repro rounds`);
        } else {
          // After an inconclusive round, try another sighting's recording (its path may avoid what blocked this one).
          if (f.status === 'inconclusive') this.f.patch(f.id, { path_source: nextPathSource(f) });
          this.f.transition(f.id, 'repro_queued', 'control', 'scheduled retry');
          await this.startVerification(this.f.get(f.id));
        }
      });
    }
  }
}

/** A finding's own report as a sighting of its cluster. */
export function sightingOf(f: Finding, rule: FindingSighting['rule'], score: number | null): FindingSighting {
  return {
    finding_id: f.id,
    session_id: f.reported_session_id,
    step_id: f.reported_step_id,
    reported_at: f.reported_at,
    symptom_check: f.symptom_check,
    ...(f.symptom_kind ? { symptom_kind: f.symptom_kind } : {}),
    rule,
    score,
  };
}

/** The sighting after the current path source, round-robin (null = the finding's own recording). */
export function nextPathSource(f: Pick<Finding, 'id' | 'sightings' | 'path_source'>): string | null {
  const ids = (f.sightings ?? []).map((s) => s.finding_id);
  if (ids.length < 2) return null;
  const cur = f.path_source ?? f.id;
  const next = ids[(Math.max(0, ids.indexOf(cur)) + 1) % ids.length]!;
  return next === f.id ? null : next;
}

export type { ReproPlan };
