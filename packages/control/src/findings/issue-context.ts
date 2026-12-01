// Facts about where a finding was found, for the issue text (docs/issue-format.md): screen, run number, persona,
// session environment and job. Read from the database at filing time; anything missing stays null.
import type { Finding, ProjectConfig, SessionEnvironment } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { IssueContext } from '../github/evidence.js';
import type { MapLookups } from '../map/provider.js';
import { one, type RowOf } from '../store/rows.js';

export function issueContext(db: Db, map: Pick<MapLookups, 'screensById'>, project: ProjectConfig, f: Finding): IssueContext {
  const screens = map.screensById([f.screen_id, ...f.repro_path.map((s) => s.expected_screen_id)].filter((x): x is string => !!x));
  const screen_names = new Map([...screens].map(([id, s]) => [id, s.name]));
  const screen = f.screen_id ? screens.get(f.screen_id) : undefined;

  const s = one<
    Pick<RowOf<'sessions'>, 'environment_json'> &
      Pick<RowOf<'jobs'>, 'persona_id' | 'run_id'> & { job_id: string; run_created_at: string | null }
  >(
    db,
    `SELECT s.environment_json, j.id AS job_id, j.persona_id, j.run_id, r.created_at AS run_created_at
       FROM sessions s JOIN jobs j ON j.id = s.job_id LEFT JOIN runs r ON r.id = j.run_id
      WHERE s.id = ?`,
    f.reported_session_id,
  );
  let run: IssueContext['run'] = null;
  if (s?.run_id) {
    const n = one<{ n: number }>(
      db,
      'SELECT COUNT(*) AS n FROM runs WHERE project_id = ? AND (created_at < ? OR (created_at = ? AND id <= ?))',
      f.project_id,
      s.run_created_at,
      s.run_created_at,
      s.run_id,
    );
    run = { id: s.run_id, number: Number(n?.n ?? 1) };
  }
  let environment: SessionEnvironment | null = null;
  try {
    environment = s?.environment_json ? (JSON.parse(s.environment_json) as SessionEnvironment) : null;
  } catch {
    environment = null;
  }
  return {
    screen: screen?.name ?? null,
    area: screen?.identity_key.area ?? null,
    run,
    persona: project.personas.find((p) => p.id === s?.persona_id)?.name ?? null,
    job_id: s?.job_id ?? null,
    environment,
    screen_names,
  };
}
