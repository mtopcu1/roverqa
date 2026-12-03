// Memory starts from zero. At the switch to records, once per project that existed before it (migration 0047 marks
// them), in one transaction:
// - control's mirrors of what the engine holds are emptied: the engine starts from nothing too, so every row of them
//   would name something the engine no longer has;
// - the open leads as sent are closed with the reason "rebuilt". What was stored before leads were kept as sent is
//   not written to: its one reader shows every lead of it closed and every unfinished verification stopped;
// - control's own map and its steering picks are left as they are. They are the archive: after the switch only runs
//   with the built-in checker read them, and a run with an engine has the engine's map and assignments instead;
// - findings, their events, their repro attempts, their verification reports and their evidence are not touched;
// - the repro jobs of the project that have not started are cancelled, and the verifications they belong to stop
//   there. A finding stored before the reset is kept read only from then on (`keptFromBefore`): no repro job is made
//   for it again and no verdict moves it, so a job that was running at the reset cannot change it either.
// Nothing is converted. What was done is kept per project (`memory_resets`), with the counts by table.
import type { Db } from '../db/migrate.js';
import { all, json, one } from '../store/rows.js';
import type { Clock } from '../util/clock.js';

/** Why a lead that was open at the switch is closed. */
export const REBUILT = 'rebuilt';
/** Why a repro job that had not started at the reset is cancelled. */
export const JOBS_OF_BEFORE = 'cancelled: the memory of its project was reset, and nothing stored before that is verified again';

/** Runs a side effect once the transaction it was asked in commits (runs/job-queue.ts has the same shape). */
type AfterCommit = (fn: () => void) => void;
/** What the reset needs of the job queue (runs/job-queue.ts): cancelling a job that has not started. */
export interface ResetJobs {
  cancel(jobId: string, why: string, after?: AfterCommit): unknown;
}

const FINDINGS = 'SELECT id FROM findings WHERE project_id = ?';
const VERIFY_JOBS = `SELECT job_id FROM engine_verify_jobs WHERE finding_id IN (${FINDINGS})`;

/**
 * The mirrors of engine truth, each with the rows of one project. In this order: the attempts go before their jobs.
 * The cursors go with them, so that the leads and the map are read from the start again.
 */
const MIRRORS: readonly (readonly [table: string, where: string])[] = [
  ['engine_screen_ids', 'project_id = ?'],
  ['engine_screens', 'project_id = ?'],
  ['engine_map_state', 'project_id = ?'],
  ['map_snapshots', 'project_id = ?'],
  ['engine_lead_cursors', 'project_id = ?'],
  ['lead_cursors', 'project_id = ?'],
  ['engine_fact_outbox', 'project_id = ?'],
  ['engine_fact_refs', 'project_id = ?'],
  ['engine_verify_attempts', `job_id IN (${VERIFY_JOBS})`],
  ['engine_verify_jobs', `finding_id IN (${FINDINGS})`],
];

/**
 * SQL: the finding `f` was stored before the reset `r` of its project. Stored is when control wrote its first history
 * entry (control's own clock); a finding without history counts from when it was reported.
 */
const STORED_BEFORE = 'COALESCE((SELECT MIN(e.at) FROM finding_events e WHERE e.finding_id = f.id), f.reported_at) <= r.at';
const RESET_DONE = "JOIN memory_resets r ON r.project_id = f.project_id AND r.state = 'done'";

/** What is kept as it is: the findings with their history, and control's own map and picks (the archive). */
const KEPT: readonly (readonly [table: string, where: string])[] = [
  ['findings', 'project_id = ?'],
  ['finding_events', `finding_id IN (${FINDINGS})`],
  ['repro_attempts', `finding_id IN (${FINDINGS})`],
  ['engine_leads', 'project_id = ?'],
  ['engine_verifications', 'project_id = ?'],
  ['screens', 'project_id = ?'],
  ['transitions', 'project_id = ?'],
  ['picks', 'project_id = ?'],
];

/** What the reset of one project did, by table: rows emptied, leads closed, rows kept. */
export interface MemoryResetCounts {
  emptied: Record<string, number>;
  closed: { leads: number; lead_checks: number };
  kept: Record<string, number>;
}

export interface MemoryReset {
  project_id: string;
  state: 'pending' | 'done';
  at: string | null;
  counts: MemoryResetCounts | null;
}

/** The reset of a project as recorded; null for a project made after the switch (nothing to reset). */
export function memoryReset(db: Db, projectId: string): MemoryReset | null {
  const r = one<{ project_id: string; state: 'pending' | 'done'; at: string | null; counts_json: string | null }>(
    db,
    'SELECT project_id, state, at, counts_json FROM memory_resets WHERE project_id = ?',
    projectId,
  );
  return r ? { project_id: r.project_id, state: r.state, at: r.at, counts: r.counts_json ? JSON.parse(r.counts_json) : null } : null;
}

/**
 * Whether the finding was stored before the memory of its project was reset. Such a finding is kept read only: it is
 * not verified again (no repro job is made for it) and no verdict moves it.
 */
export function keptFromBefore(db: Db, findingId: string): boolean {
  return !!one(db, `SELECT 1 FROM findings f ${RESET_DONE} WHERE f.id = ? AND ${STORED_BEFORE}`, findingId);
}

/** What a caller is told when it asks for a repro job of a finding kept from before the reset. */
export function keptReadOnly(findingId: string): string {
  return `finding ${findingId} was stored before the memory of its project was reset: it is read only and is not verified again`;
}

/** `fn` in one transaction; what it hands to `after` (bus events) runs once that has committed, never for a rollback. */
function committed<T>(db: Db, fn: (after: AfterCommit) => T): T {
  const later: (() => void)[] = [];
  const out = db.transaction(() => fn((f) => later.push(f)))();
  for (const f of later) f();
  return out;
}

/**
 * Stops what could still verify a finding from before the reset of a project (the reset is recorded as done):
 * - every repro job that has not started (queued, or placed with an agent that has not started it) and is from before
 *   the reset, or belongs to a finding from before it, is cancelled with the reason;
 * - the open jobs of the verification of such a finding are closed, so the end of one that was running at the reset
 *   is not followed by another job.
 * Returns the number of jobs cancelled; a second call finds nothing.
 */
function stopJobsOfBefore(db: Db, projectId: string, jobs: ResetJobs, after: AfterCommit): number {
  const kept = `SELECT f.id FROM findings f ${RESET_DONE} WHERE f.project_id = ? AND ${STORED_BEFORE}`;
  const unstarted = all<{ id: string }>(
    db,
    `SELECT j.id FROM jobs j JOIN memory_resets r ON r.project_id = j.project_id AND r.state = 'done'
      WHERE j.project_id = ? AND j.kind = 'repro' AND j.status IN ('queued', 'assigned')
        AND (j.created_at <= r.at OR j.finding_id IN (${kept}))
      ORDER BY j.created_at, j.id`,
    projectId,
    projectId,
  );
  for (const { id } of unstarted) jobs.cancel(id, JOBS_OF_BEFORE, after);
  db.prepare(`UPDATE repro_layer_jobs SET done = 1 WHERE done = 0 AND finding_id IN (${kept})`).run(projectId);
  return unstarted.length;
}

/** Resets one project now, whatever its mark says, and records it. One transaction: all of it or nothing. */
export function resetProject(db: Db, projectId: string, at: string, jobs: ResetJobs): MemoryResetCounts {
  return committed(db, (after): MemoryResetCounts => {
    const emptied: Record<string, number> = {};
    for (const [table, where] of MIRRORS) emptied[table] = db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(projectId).changes;
    const closed = {
      // Leads as sent: an open one, or one whose check had not said yet. Its open checks stop with it.
      lead_checks: db
        .prepare("UPDATE lead_checks SET state = 'stopped', updated_at = ? WHERE project_id = ? AND state IN ('requested', 'running')")
        .run(at, projectId).changes,
      leads: db
        .prepare(
          "UPDATE leads SET status = 'closed', status_reason = ?, updated_at = ? WHERE project_id = ? AND status IN ('open', 'checking')",
        )
        .run(REBUILT, at, projectId).changes,
    };
    const kept: Record<string, number> = {};
    for (const [table, where] of KEPT)
      kept[table] = one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, projectId)?.n ?? 0;
    const counts = { emptied, closed, kept };
    db.prepare(
      `INSERT INTO memory_resets (project_id, state, at, counts_json) VALUES (?, 'done', ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET state = 'done', at = excluded.at, counts_json = excluded.counts_json`,
    ).run(projectId, at, json(counts));
    // Once the reset is recorded: the jobs are told from the findings by its time.
    stopJobsOfBefore(db, projectId, jobs, after);
    return counts;
  });
}

/**
 * Resets every project still marked, oldest mark first, and returns those. Then, for every project whose reset is
 * done, stops the repro jobs from before it that are still waiting: a reset done by a control that left them is made
 * up for here. Does nothing once both are done: safe at every start.
 */
export function startFromZero(db: Db, clock: Clock, jobs: ResetJobs): MemoryReset[] {
  const pending = all<{ project_id: string }>(db, "SELECT project_id FROM memory_resets WHERE state = 'pending' ORDER BY rowid");
  const reset = pending.map(({ project_id }) => {
    const at = clock.now().toISOString();
    return { project_id, state: 'done' as const, at, counts: resetProject(db, project_id, at, jobs) };
  });
  for (const { project_id } of all<{ project_id: string }>(db, "SELECT project_id FROM memory_resets WHERE state = 'done' ORDER BY rowid"))
    committed(db, (after) => stopJobsOfBefore(db, project_id, jobs, after));
  return reset;
}
