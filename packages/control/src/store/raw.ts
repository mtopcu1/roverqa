// Raw-layer reads and writes shared by the API, the agent hub and the seed. Writes are idempotent upserts by id
// (decision D7: agent-generated ids make re-delivery after a reconnect harmless).
import type { Agent, AgentSession, Job, ProjectConfig, Run, RunChecker, Step, UsageRecord } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { ControlError, notFound } from '../util/errors.js';
import { AppHealthStore } from './app-health.js';
import { AssignmentStore } from './assignments.js';
import { LeadStore } from './leads.js';
import { MapSnapshotStore } from './map-snapshot.js';
import { readProject, readProjects, writeProject } from './projects.js';
import { RecordStore } from './records.js';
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

/** Chooses the checker of a run that is about to get its row and names none. */
export type CheckerOfNewRun = (run: Run) => RunChecker;

export interface RawStoreOptions {
  /**
   * Who chooses the checker of a new run that names none. Null: nobody, and such a run is refused. Left out: control's
   * own checks, which is what checks a run until a checker is chosen where runs start.
   */
  checkerOfNewRun?: CheckerOfNewRun | null;
}

export class RawStore {
  /** The agents' records as sent, in the order of their streams. */
  readonly records: RecordStore;
  /** Leads, their checks and verdicts, as their checker sent them. */
  readonly leads: LeadStore;
  /** Assignments, their results, and what the checker last said was left for a job. */
  readonly assignments: AssignmentStore;
  /** The last health checks of each app instance. */
  readonly appHealth: AppHealthStore;
  /** The last map a checker sent for a project. */
  readonly mapSnapshots: MapSnapshotStore;
  private readonly checkerOfNewRun: CheckerOfNewRun | null;

  constructor(
    readonly db: Db,
    opts: RawStoreOptions = {},
  ) {
    this.records = new RecordStore(db);
    this.leads = new LeadStore(db);
    this.assignments = new AssignmentStore(db);
    this.appHealth = new AppHealthStore(db);
    this.mapSnapshots = new MapSnapshotStore(db);
    this.checkerOfNewRun = opts.checkerOfNewRun === undefined ? () => 'builtin' : opts.checkerOfNewRun;
  }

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

  /**
   * Writes a run. A run gets its checker with its row and keeps it: a new run that names none gets the one chosen
   * for it (and is refused when nobody chooses), a run that exists keeps the one it has, whatever the caller holds,
   * and a caller that names another one is refused. A run from before runs had a checker stays without one.
   */
  putRun(r: Run): void {
    const stored = one<{ checker: RunChecker | null }>(this.db, 'SELECT checker FROM runs WHERE id = ?', r.id);
    if (!stored) {
      const checker = r.checker ?? this.checkerOfNewRun?.(r);
      if (!checker) throw new ControlError('internal', `run ${r.id} has no checker: a run is created with one`);
      upsert(this.db, 'runs', runToRow({ ...r, checker }));
      return;
    }
    if (r.checker !== undefined && r.checker !== stored.checker)
      throw new ControlError('conflict', `the checker of run ${r.id} never changes (it is ${stored.checker ?? 'not known'})`);
    upsert(this.db, 'runs', { ...runToRow(r), checker: stored.checker });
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
  /** The area the job was first sent to; null when it has none (yet). Not part of the job as the API shows it. */
  jobHomeArea(id: string): string | null {
    return one<{ home_area: string | null }>(this.db, 'SELECT home_area FROM jobs WHERE id = ?', id)?.home_area ?? null;
  }
  setJobHomeArea(id: string, area: string): void {
    this.db.prepare('UPDATE jobs SET home_area = ? WHERE id = ?').run(area, id);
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
