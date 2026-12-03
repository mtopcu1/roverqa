// The queue verification runs its repro jobs on (docs/reference/findings.md#verification-boundary). The verification
// engine (findings/repro-layers.ts by default) decides WHAT to replay; the queue owns the job rows, the persona a job
// runs as, cancelling and handing jobs to agents. Nothing outside runs/ writes a repro job.
import type { Job, JobStatus } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import { keptFromBefore, keptReadOnly } from '../memory/reset.js';
import type { RawStore } from '../store/raw.js';
import { one } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ControlError } from '../util/errors.js';
import { newId } from '../util/ids.js';

/**
 * Runs a side effect (a bus event) once the caller's transaction commits. A caller writing inside a transaction
 * passes its own, so nothing is announced for a write that rolls back; the default runs it at once.
 */
export type AfterCommit = (fn: () => void) => void;

const now: AfterCommit = (fn) => fn();

/** One repro job to queue for a finding. */
export interface ReproJobSpec {
  projectId: string;
  findingId: string;
  /** The session the finding was found in: the job runs as its persona (the project's first when that one is gone). */
  personaFromSessionId: string;
}

/** What verification needs from the job runner. Implemented by RunsJobQueue; tests and other engines can bring their own. */
export interface JobQueue {
  /**
   * Store a queued repro job (no run). Writes only: `job.updated` goes through `after`, and `schedule` places it.
   * Throws for a finding kept from before the memory of its project was reset: it is read only (memory/reset.ts).
   */
  enqueue(spec: ReproJobSpec, after?: AfterCommit): Job;
  /**
   * Cancel a job that has not started: one still queued, or one placed with an agent that has not started it (the
   * agent is told to stop it and is free again). Null when it is missing or has started (its late end is the
   * caller's to ignore).
   */
  cancel(jobId: string, why: string, after?: AfterCommit): Job | null;
  /** The job's status, null when no such job is stored. */
  status(jobId: string): JobStatus | null;
  /** Hand queued jobs to agents now. A throw leaves them queued for the next pass. */
  schedule(): void;
  /** Every change of a project's repro jobs that belong to a finding (queued, started, ended). Returns the unsubscribe. */
  onReproJob(projectId: string, fn: (job: Job) => void): () => void;
}

export interface RunsJobQueueDeps {
  db: Db;
  store: RawStore;
  bus: EventBus;
  clock: Clock;
  /** Hand queued jobs to agents (Runs.tick). */
  tick: () => void;
  /**
   * A job placed with an agent is taken back before it started: the agent is told to stop it (a durable `job.stop`,
   * written in the caller's transaction) and what the job held (its host slot, its claims on the map) is released.
   */
  recall: (job: Job & { agent_id: string }, why: string) => void;
}

/** The default queue: rows in `jobs`, placed by Runs' dispatcher, announced on the event bus. */
export class RunsJobQueue implements JobQueue {
  constructor(private readonly d: RunsJobQueueDeps) {}

  enqueue(spec: ReproJobSpec, after: AfterCommit = now): Job {
    // The one place a repro job is made: none for a finding that is kept read only.
    if (keptFromBefore(this.d.db, spec.findingId)) throw new ControlError('conflict', keptReadOnly(spec.findingId));
    const t = this.d.clock.now();
    const job: Job = {
      id: newId('job', t.getTime()),
      project_id: spec.projectId,
      run_id: null,
      kind: 'repro',
      persona_id: this.persona(spec),
      mode: null,
      finding_id: spec.findingId,
      agent_id: null,
      status: 'queued',
      created_at: t.toISOString(),
      started_at: null,
      ended_at: null,
      outcome_summary: null,
    };
    this.d.store.putJob(job);
    after(() => this.d.bus.publish(job.project_id, { type: 'job.updated', job }));
    return job;
  }

  cancel(jobId: string, why: string, after: AfterCommit = now): Job | null {
    // A job that is gone (a row left by a write that was not atomic yet) has nothing to cancel.
    const status = this.status(jobId);
    if (status !== 'queued' && status !== 'assigned') return null;
    const job = this.d.store.job(jobId);
    if (job.agent_id) this.takeBack({ ...job, agent_id: job.agent_id }, why);
    const cancelled: Job = {
      ...job,
      status: 'cancelled',
      ended_at: this.d.clock.now().toISOString(),
      outcome_summary: why,
      outcome: { type: 'cancelled' },
    };
    this.d.store.putJob(cancelled);
    after(() => this.d.bus.publish(cancelled.project_id, { type: 'job.updated', job: cancelled }));
    return cancelled;
  }

  /** The agent the job was placed with is free again and, while control still knows it, told to stop the job. */
  private takeBack(job: Job & { agent_id: string }, why: string): void {
    const freed = this.d.db
      .prepare(
        "UPDATE agents SET current_job_id = NULL, status = IIF(status = 'busy', 'online', status) WHERE id = ? AND current_job_id = ?",
      )
      .run(job.agent_id, job.id).changes;
    if (freed || one(this.d.db, 'SELECT 1 FROM agents WHERE id = ?', job.agent_id)) this.d.recall(job, why);
  }

  status(jobId: string): JobStatus | null {
    return one<{ status: JobStatus }>(this.d.db, 'SELECT status FROM jobs WHERE id = ?', jobId)?.status ?? null;
  }

  schedule(): void {
    this.d.tick();
  }

  onReproJob(projectId: string, fn: (job: Job) => void): () => void {
    return this.d.bus.subscribe(projectId, (e) => {
      if (e.type === 'job.updated' && e.job.kind === 'repro' && e.job.finding_id) fn(e.job);
    });
  }

  /** The reporting session's persona while the project still has it, else the project's first. */
  private persona(spec: ReproJobSpec): string {
    const reporting = this.d.store.job(this.d.store.session(spec.personaFromSessionId).job_id);
    const personas = this.d.store.project(spec.projectId).personas;
    return personas.some((p) => p.id === reporting.persona_id) ? reporting.persona_id : (personas[0]?.id ?? reporting.persona_id);
  }
}
