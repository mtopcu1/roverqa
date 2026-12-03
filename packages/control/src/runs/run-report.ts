// How a run ends, and its report (Run.report): coverage, steps, findings and tokens of its sessions, written then.
//
// A job ends with one JobOutcome (`jobOutcomeOf`), and the end of a run is derived from the outcomes of its jobs by
// one rule (`runEnd`). Nothing else decides how a run ended.
import {
  type InfraError,
  infraUnknown,
  isTerminalJobStatus,
  type Job,
  type JobOutcome,
  type Run,
  type TerminalJobStatus,
  type Unknown,
  unknown,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { MapProvider } from '../map/provider.js';
import type { RawStore } from '../store/raw.js';
import { all, one } from '../store/rows.js';

const SAID_MAX = 4000;
/** How a refusal of a service failed, in the words of an unknown. */
const INFRA_KIND = {
  budget: 'budget',
  auth: 'auth',
  timeout: 'timeout',
  rate_limit: 'outage',
  server: 'outage',
  network: 'outage',
} as const;

/** Why a job a service refused could not go on. The app under test is no service: an app that failed is unhealthy. */
function blockedReason(infra: InfraError | null, detail: string | null): Unknown {
  const said = detail ?? undefined;
  // Nobody kept track of what stopped it.
  if (!infra) return unknown('not_tracked', said);
  return infra.service === 'app'
    ? unknown('app_unhealthy', said)
    : infraUnknown({ service: infra.service, kind: INFRA_KIND[infra.kind] }, said);
}

const agrees = (status: TerminalJobStatus, outcome: JobOutcome): boolean =>
  status === 'completed' ? outcome.type === 'completed' || outcome.type === 'gave_up' : outcome.type === status;

/**
 * The outcome a job ends with. What was already said (the agent's last word, or control's own decision) stays when it
 * fits the status the job ends in; otherwise the status, the summary and the refusal say it.
 */
export function jobOutcomeOf(
  status: TerminalJobStatus,
  said: JobOutcome | undefined,
  summary: string | null,
  infra: InfraError | null,
): JobOutcome {
  if (said && agrees(status, said)) return said;
  if (status === 'blocked') return { type: 'blocked', reason: blockedReason(infra, summary) };
  if (status === 'failed') return { type: 'failed', error: (summary?.trim() || 'the job failed').slice(0, SAID_MAX) };
  return { type: status };
}

/** How a run ended. `blocked` carries the reason most of its blocked jobs gave; `failed` the first error. */
export type RunEnd =
  | { type: 'completed' }
  | { type: 'blocked'; reason: Unknown }
  | { type: 'failed'; error: string }
  | { type: 'cancelled' };

/** One ended job of a run: its outcome, and whether it ever started. */
export interface EndedJob {
  outcome: JobOutcome;
  started: boolean;
}

const reasonKey = (r: Unknown): string => (r.infra ? `infra:${r.infra.service}:${r.infra.kind}` : r.reason);

/** The reason most blocked jobs gave; the earliest job's on a tie. */
function dominantReason(reasons: readonly Unknown[]): Unknown | undefined {
  const count = new Map<string, number>();
  for (const r of reasons) count.set(reasonKey(r), (count.get(reasonKey(r)) ?? 0) + 1);
  const most = Math.max(0, ...count.values());
  return reasons.find((r) => count.get(reasonKey(r)) === most);
}

/**
 * The one rule for how a run ends, from the outcomes of its jobs (all ended):
 * 1. a job did its work (completed, gave up by its own decision, or was stopped after it started): `completed`;
 * 2. else a job was blocked: `blocked`, with the reason. A run nothing got done in is never completed;
 * 3. else a job failed: `failed`, with the error;
 * 4. else every job was cancelled before it started: `cancelled`.
 */
export function runEnd(jobs: readonly EndedJob[]): RunEnd {
  const worked = jobs.some(
    ({ outcome: o, started }) => o.type === 'completed' || o.type === 'gave_up' || (o.type === 'cancelled' && started),
  );
  if (worked) return { type: 'completed' };
  const reason = dominantReason(jobs.flatMap(({ outcome: o }) => (o.type === 'blocked' ? [o.reason] : [])));
  if (reason) return { type: 'blocked', reason };
  const failed = jobs.map((j) => j.outcome).find((o) => o.type === 'failed');
  return failed ? { type: 'failed', error: failed.error } : { type: 'cancelled' };
}

/** The ended jobs of a run for `runEnd`; null while one has not ended. A job from before outcomes were stored says it by its status. */
export function endedJobs(jobs: readonly Job[]): EndedJob[] | null {
  const out: EndedJob[] = [];
  for (const job of jobs) {
    if (!isTerminalJobStatus(job.status)) return null;
    out.push({
      outcome: jobOutcomeOf(job.status, job.outcome, job.outcome_summary, job.infra_error ?? null),
      started: job.started_at !== null,
    });
  }
  return out;
}

/** A job that goes back to the queue has not ended: what its last end said is dropped. */
export function notEnded(job: Job): Job {
  const { outcome: _was, ...rest } = job;
  return rest;
}

/**
 * A run's end in the fields of a stored run. A run that did its work keeps why it was stopped (a time limit, a cap, a
 * person); a blocked run is `failed` with `infra_error`, the only end of a stored run that says nothing got done
 * because something outside the jobs stopped them.
 */
export function runEndFields(end: RunEnd, stopped: Run['end_reason']): Pick<Run, 'status' | 'end_reason'> {
  if (end.type === 'completed') return { status: 'completed', end_reason: stopped ?? 'done' };
  if (end.type === 'blocked') return { status: 'failed', end_reason: 'infra_error' };
  if (end.type === 'failed') return { status: 'failed', end_reason: 'error' };
  return { status: 'cancelled', end_reason: stopped ?? 'done' };
}

export function runReport(
  db: Db,
  store: Pick<RawStore, 'run' | 'jobsOfRun'>,
  map: Pick<MapProvider, 'sessionCoverage'>,
  runId: string,
): NonNullable<Run['report']> {
  const sessions = all<{ id: string }>(db, 'SELECT s.id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE j.run_id = ?', runId).map(
    (r) => r.id,
  );
  const inSessions = `(${sessions.map(() => '?').join(',') || "''"})`;
  const { visited, discovered, flows } = map.sessionCoverage(store.run(runId).project_id, sessions);
  const steps = one<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM steps WHERE run_id = ?', runId)!.n;
  const findings = one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM findings WHERE reported_session_id IN ${inSessions}`, ...sessions)!.n;
  const tokens = (source: string) => {
    const r = one<{ i: number; o: number; cr: number; cw: number; n: number }>(
      db,
      `SELECT COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(output_tokens),0) AS o, COALESCE(SUM(cache_read_tokens),0) AS cr,
              COALESCE(SUM(cache_write_tokens),0) AS cw, COUNT(*) AS n
         FROM usage_records u JOIN jobs j ON j.id = u.job_id WHERE j.run_id = ? AND u.source = ?`,
      runId,
      source,
    )!;
    return { input: r.i, output: r.o, cache_read: r.cr, cache_write: r.cw, calls: r.n };
  };
  const outcomes = store
    .jobsOfRun(runId)
    .filter((j) => j.kind === 'mission' && j.outcome_summary)
    .map((j) => j.outcome_summary);
  return {
    screens_discovered: discovered,
    screens_visited: visited,
    flows_covered: flows,
    steps,
    findings_reported: findings,
    brain_tokens: tokens('brain'),
    vision_tokens: tokens('vision'),
    mission_outcome: outcomes.length > 0 ? outcomes.join('\n') : null,
  };
}
