// Per-persona track record for the Personas page: runs, confirmed bugs, last run, running now and the last 3
// confirmed findings. Findings carry no persona of their own: finding → reported session → job → persona.
// Verification (repro) jobs replay someone else's finding, so they count for nothing here.
import type { PersonaStats } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';

const LIVE = "('assigned', 'starting', 'running', 'paused', 'stopping')";
const FOUND = "('confirmed', 'filed')";

export function personaStats(db: Db, projectId: string, personaIds: readonly string[]): PersonaStats[] {
  const jobs = db
    .prepare(
      `SELECT persona_id,
              COUNT(DISTINCT run_id) AS runs,
              MAX(COALESCE(started_at, created_at)) AS last_run_at,
              MAX(status IN ${LIVE}) AS running
         FROM jobs WHERE project_id = ? AND kind != 'repro' GROUP BY persona_id`,
    )
    .all(projectId) as { persona_id: string; runs: number; last_run_at: string | null; running: number }[];
  const found = db
    .prepare(
      `SELECT j.persona_id, f.id, f.title, f.severity, f.reported_at
         FROM findings f JOIN sessions s ON s.id = f.reported_session_id JOIN jobs j ON j.id = s.job_id
        WHERE f.project_id = ? AND f.status IN ${FOUND} AND j.kind != 'repro'
        ORDER BY f.reported_at DESC, f.id DESC`,
    )
    .all(projectId) as {
    persona_id: string;
    id: string;
    title: string;
    severity: PersonaStats['recent_findings'][number]['severity'];
    reported_at: string;
  }[];

  const byJob = new Map(jobs.map((j) => [j.persona_id, j]));
  return personaIds.map((id) => {
    const j = byJob.get(id);
    const mine = found.filter((f) => f.persona_id === id);
    return {
      persona_id: id,
      runs: j?.runs ?? 0,
      bugs_found: mine.length,
      last_run_at: j?.last_run_at ?? null,
      running: Boolean(j?.running),
      recent_findings: mine.slice(0, 3).map(({ id: fid, title, severity, reported_at }) => ({ id: fid, title, severity, reported_at })),
    };
  });
}
