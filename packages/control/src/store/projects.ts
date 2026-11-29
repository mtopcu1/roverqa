// The projects table and the config JSON inside it. Every read of a project's config goes through the ProjectConfig
// zod parse here, so defaults and the stored shape are read one way everywhere (steering, usage, health, the API).
import { type ProjectConfig, ProjectConfig as ProjectConfigSchema } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, json, one, type RowOf, upsert } from './rows.js';

type ProjectRow = RowOf<'projects'>;

const fromRow = (r: ProjectRow): ProjectConfig =>
  ProjectConfigSchema.parse({ id: r.id, name: r.name, created_at: r.created_at, ...JSON.parse(r.config_json) });

export function writeProject(db: Db, p: ProjectConfig): void {
  const { id, name, created_at, ...config } = p;
  upsert(db, 'projects', { id, name, config_json: json(config), created_at } satisfies ProjectRow);
}

/** The project, or null when there is none with that id. */
export function readProject(db: Db, id: string): ProjectConfig | null {
  const r = one<ProjectRow>(db, 'SELECT * FROM projects WHERE id = ?', id);
  return r ? fromRow(r) : null;
}

/** Every project, oldest first. */
export function readProjects(db: Db): ProjectConfig[] {
  return all<ProjectRow>(db, 'SELECT * FROM projects ORDER BY created_at, id').map(fromRow);
}
