// Raw-layer reads and writes shared by the API, the agent hub and the seed. Writes are idempotent upserts by id
// (decision D7: agent-generated ids make re-delivery after a reconnect harmless).
import type { Agent, AgentSession, Job, ProjectConfig, Run, Step, UsageRecord } from '@roverqa/shared';
import { ProjectConfig as ProjectConfigSchema } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { notFound } from '../util/errors.js';
import {
  agentFromRow,
  all,
  jobFromRow,
  jobToRow,
  json,
  one,
  type Row,
  type RowOf,
  runFromRow,
  runToRow,
  sessionFromRow,
  sessionToRow,
  stepFromRow,
  stepToRow,
  upsert,
  usageFromRow,
} from './rows.js';

export class RawStore {
  constructor(readonly db: Db) {}

  // -------------------------------------------------------------- projects

  putProject(p: ProjectConfig): void {
    const { id, name, created_at, ...config } = p;
    upsert(this.db, 'projects', { id, name, config_json: json(config), created_at });
  }

  project(id: string): ProjectConfig {
    const r = one<Row>(this.db, 'SELECT * FROM projects WHERE id = ?', id);
    if (!r) throw notFound('project', id);
    return ProjectConfigSchema.parse({ id: r.id, name: r.name, created_at: r.created_at, ...JSON.parse(r.config_json) });
  }

  projects(): ProjectConfig[] {
    return all<{ id: string }>(this.db, 'SELECT id FROM projects ORDER BY created_at, id').map((r) => this.project(r.id));
  }

  // -------------------------------------------------------------- agents

  agent(id: string): Agent | null {
    const r = one<RowOf<'agents'>>(this.db, 'SELECT * FROM agents WHERE id = ?', id);
    return r ? agentFromRow(r) : null;
  }

  agents(): Agent[] {
    return all<RowOf<'agents'>>(this.db, 'SELECT * FROM agents ORDER BY created_at, id').map(agentFromRow);
  }

  // -------------------------------------------------------------- runs, jobs, sessions

  putRun(r: Run): void {
    upsert(this.db, 'runs', runToRow(r));
  }
  run(id: string): Run {
    const r = one<RowOf<'runs'>>(this.db, 'SELECT * FROM runs WHERE id = ?', id);
    if (!r) throw notFound('run', id);
    return runFromRow(r);
  }

  /** A job of a finding without its own priority takes the finding's (Finding.priority: all its jobs follow it). */
  putJob(j: Job): void {
    const inherited =
      j.priority === undefined && j.finding_id
        ? (one<{ priority: number }>(this.db, 'SELECT priority FROM findings WHERE id = ?', j.finding_id)?.priority ?? 0)
        : undefined;
    upsert(this.db, 'jobs', jobToRow(inherited ? { ...j, priority: inherited } : j));
  }
  job(id: string): Job {
    const r = one<RowOf<'jobs'>>(this.db, 'SELECT * FROM jobs WHERE id = ?', id);
    if (!r) throw notFound('job', id);
    return jobFromRow(r);
  }
  jobsOfRun(runId: string): Job[] {
    return all<RowOf<'jobs'>>(this.db, 'SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at, id', runId).map(jobFromRow);
  }

  putSession(s: AgentSession): void {
    upsert(this.db, 'sessions', sessionToRow(s));
  }
  sessionsOfRun(runId: string): AgentSession[] {
    return all<RowOf<'sessions'>>(
      this.db,
      'SELECT s.* FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE j.run_id = ? ORDER BY s.started_at, s.id',
      runId,
    ).map(sessionFromRow);
  }
  session(id: string): AgentSession {
    const r = one<RowOf<'sessions'>>(this.db, 'SELECT * FROM sessions WHERE id = ?', id);
    if (!r) throw notFound('session', id);
    return sessionFromRow(r);
  }

  // -------------------------------------------------------------- steps

  /** Returns false when the step was already stored (re-delivery). Steps are immutable. */
  putStep(s: Step): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO steps (${Object.keys(stepToRow(s)).join(', ')}) VALUES (${Object.keys(stepToRow(s))
          .map((k) => `@${k}`)
          .join(', ')})`,
      )
      .run(stepToRow(s));
    return res.changes > 0;
  }
  step(id: string): Step {
    const r = one<RowOf<'steps'>>(this.db, 'SELECT * FROM steps WHERE id = ?', id);
    if (!r) throw notFound('step', id);
    return stepFromRow(r);
  }

  // -------------------------------------------------------------- usage

  /** Returns the records that were new. */
  putUsage(records: UsageRecord[]): UsageRecord[] {
    const fresh: UsageRecord[] = [];
    for (const u of records) {
      const before = one(this.db, 'SELECT 1 FROM usage_records WHERE id = ?', u.id);
      upsert(this.db, 'usage_records', { ...u }, 'IGNORE');
      if (!before) fresh.push(u);
    }
    return fresh;
  }
  usage(id: string): UsageRecord | null {
    const r = one<RowOf<'usage_records'>>(this.db, 'SELECT * FROM usage_records WHERE id = ?', id);
    return r ? usageFromRow(r) : null;
  }
}
