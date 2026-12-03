// Memory starts from zero. At the switch to records, once per project that existed before it (migration 0047 marks
// them), in one transaction:
// - control's mirrors of what the engine holds are emptied: the engine starts from nothing too, so every row of them
//   would name something the engine no longer has;
// - the open leads are closed with the reason "rebuilt", in the inbox of leads as sent and in the older one;
// - control's own map and its steering picks are left as they are. They are the archive: after the switch only runs
//   with the built-in checker read them, and a run with an engine has the engine's map and assignments instead;
// - findings, their events, their repro attempts, their verification reports and their evidence are not touched.
// Nothing is converted. What was done is kept per project (`memory_resets`), with the counts by table.
import type { Db } from '../db/migrate.js';
import { all, json, one } from '../store/rows.js';
import type { Clock } from '../util/clock.js';

/** Why a lead that was open at the switch is closed. */
export const REBUILT = 'rebuilt';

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

/** What is kept as it is: the findings with their history, and control's own map and picks (the archive). */
const KEPT: readonly (readonly [table: string, where: string])[] = [
  ['findings', 'project_id = ?'],
  ['finding_events', `finding_id IN (${FINDINGS})`],
  ['repro_attempts', `finding_id IN (${FINDINGS})`],
  ['engine_verifications', 'project_id = ?'],
  ['screens', 'project_id = ?'],
  ['transitions', 'project_id = ?'],
  ['picks', 'project_id = ?'],
];

/** What the reset of one project did, by table: rows emptied, leads closed, rows kept. */
export interface MemoryResetCounts {
  emptied: Record<string, number>;
  closed: { leads: number; engine_leads: number; lead_checks: number; engine_verifications: number };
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

/** Resets one project now, whatever its mark says, and records it. One transaction: all of it or nothing. */
export function resetProject(db: Db, projectId: string, at: string): MemoryResetCounts {
  return db.transaction((): MemoryResetCounts => {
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
      // The older inbox has no closed: a lead that was new there (a warning, one past the cap, one no finding could be
      // made of) is dismissed with the reason as its note. Nothing is told to the engine: it dropped its leads itself.
      engine_leads: db
        .prepare(
          `UPDATE engine_leads SET status = 'dismissed', note = ?, updated_at = ?, dismiss_state = NULL, dismiss_attempts = 0,
             dismiss_error = NULL, dismiss_tried_at = NULL
           WHERE project_id = ? AND status IN ('warning', 'capped', 'unmapped')`,
        )
        .run(REBUILT, at, projectId).changes,
      // A verification the engine had not finished can't finish: its jobs are gone and the engine forgot its plan.
      engine_verifications: db
        .prepare(
          "UPDATE engine_verifications SET state = 'stopped', error = ?, updated_at = ? WHERE project_id = ? AND state IN ('planning', 'running')",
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
    return counts;
  })();
}

/** Resets every project still marked, oldest mark first. Does nothing once they are done: safe at every start. */
export function startFromZero(db: Db, clock: Clock): MemoryReset[] {
  const pending = all<{ project_id: string }>(db, "SELECT project_id FROM memory_resets WHERE state = 'pending' ORDER BY rowid");
  return pending.map(({ project_id }) => {
    const at = clock.now().toISOString();
    return { project_id, state: 'done' as const, at, counts: resetProject(db, project_id, at) };
  });
}
