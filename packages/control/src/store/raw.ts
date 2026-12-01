// Raw-layer reads and writes shared by the API, the agent hub and the seed. Writes are idempotent upserts by id
// (decision D7: agent-generated ids make re-delivery after a reconnect harmless).
import type { Agent, AgentSession, Job, ProjectConfig, Run, Step, UsageRecord } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { notFound } from '../util/errors.js';
import { readProject, readProjects, writeProject } from './projects.js';
import {
  agentFromRow,
  all,
  jobFromRow,
  jobToRow,
  one,
  type ProjectUsageRow,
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
    writeProject(this.db, p);
  }

  project(id: string): ProjectConfig {
    const p = readProject(this.db, id);
    if (!p) throw notFound('project', id);
    return p;
  }

  projects(): ProjectConfig[] {
    return readProjects(this.db);
  }

  // -------------------------------------------------------------- agents

  agent(id: string): Agent | null {
    const r = one<RowOf<'agents'>>(this.db, 'SELECT * FROM agents WHERE id = ?', id);
    return r ? agentFromRow(r) : null;
  }

  agents(): Agent[] {
    return all<RowOf<'agents'>>(this.db, 'SELECT * FROM agents ORDER BY created_at, id').map(agentFromRow);
  }

  /** A single-use agent whose container is gone (token revoked): it never comes back. Kept for history. */
  finishAgent(id: string, at: string): void {
    this.db.prepare("UPDATE agents SET status = 'offline', current_job_id = NULL, finished_at = ? WHERE id = ?").run(at, id);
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
  /** The job's stored container output (Job.output_tail): kept out of `job()`, which job lists and the hub use. */
  jobOutputTail(id: string): string | null {
    return one<{ output_tail: string | null }>(this.db, 'SELECT output_tail FROM jobs WHERE id = ?', id)?.output_tail ?? null;
  }
  setJobOutputTail(id: string, tail: string): void {
    this.db.prepare('UPDATE jobs SET output_tail = ? WHERE id = ?').run(tail, id);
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
    const r = one<ProjectUsageRow>(this.db, 'SELECT * FROM usage_records WHERE id = ? AND project_id IS NOT NULL', id);
    return r ? usageFromRow(r) : null;
  }
}
