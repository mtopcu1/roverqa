// A run's report (Run.report): coverage, steps, findings and tokens of its sessions, written when the run ends.
import type { Run } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { MapProvider } from '../map/provider.js';
import type { RawStore } from '../store/raw.js';
import { all, one } from '../store/rows.js';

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
