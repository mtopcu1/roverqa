// The record frames of an agent (`stream.record`, `assignment.result`, `app.health`, `job.outcome`) and its request
// for an assignment. The hub hands each one here after the seq and scope checks; this file stores it as sent and
// passes it to the module that works with it. Nothing here reads what a record means.
//
//   stream.record      stored as the next record of its stream (store/records.ts), then offered to the engine when the
//                      job's run is checked by the engine (engine/facts.ts). A rejected record is stored like any
//                      other and said in the log.
//   assignment.result  stored on its assignment (store/assignments.ts)
//   app.health         stored for the app of its job (store/app-health.ts, under engine/facts.ts `appHealthKey`)
//   job.outcome        stored on the job
//   assignment.request answered with an offer: the assignment the steering module opens, or none
//
// A later module takes a frame by adding a handler (`agentFrames(host).on(...)`) in its `register` hook; it runs after
// the frame is stored. A record is stored and counted as received in one step, so a record without an id (a gap, a
// rejected record) that is sent again is never stored twice. For that reason a record handler that throws does not
// make the agent send the record again: the error is logged and the record stays in the store, where the module
// finds it. The handlers of the other frames store by id, so a throw there makes the agent resend as usual.
import {
  type AppHealth,
  AppInstanceId,
  type Assignment,
  type AssignmentResult,
  errorMessage,
  type JobOutcome,
  type Logger,
  type RunChecker,
  runChecker,
  type StreamRecord,
} from '@roverqa/shared';
import { appHealthKey } from '../engine/facts.js';
import type { StoredAssignment } from '../store/assignments.js';
import type { RawStore } from '../store/raw.js';
import { type StreamOwner, streamOf } from '../store/records.js';

/** What a handler gets with every frame: whose job it is. */
export interface FrameJob {
  agent_id: string;
  job_id: string;
  project_id: string;
  run_id: string | null;
}

export interface AgentFrameHandlers {
  /** A record was stored. `stored` is false for one control already had (sent again). */
  record: (job: FrameJob, record: StreamRecord, at: { stream: string; record_no: number; stored: boolean }) => void | Promise<void>;
  /** A result arrived. `assignment` is null when control never opened it; `stored` is false for a second result. */
  assignmentResult: (
    job: FrameJob,
    result: AssignmentResult,
    of: { stored: boolean; assignment: StoredAssignment | null },
  ) => void | Promise<void>;
  appHealth: (job: FrameJob, health: AppHealth) => void | Promise<void>;
  jobOutcome: (job: FrameJob, outcome: JobOutcome) => void | Promise<void>;
  /** The next assignment of the job; undefined leaves the job unassigned (the agent explores by itself). */
  assignmentRequest: (job: FrameJob) => Assignment | undefined | Promise<Assignment | undefined>;
}

/** The handlers of one control. One handler per frame: a second one is refused. */
export class AgentFrames {
  private readonly handlers: Partial<AgentFrameHandlers> = {};

  on<K extends keyof AgentFrameHandlers>(frame: K, handler: AgentFrameHandlers[K]): void {
    if (this.handlers[frame]) throw new Error(`the agent frame ${frame} already has a handler`);
    this.handlers[frame] = handler;
  }

  get<K extends keyof AgentFrameHandlers>(frame: K): Partial<AgentFrameHandlers>[K] {
    return this.handlers[frame];
  }
}

const perControl = new WeakMap<object, AgentFrames>();

/**
 * The frame handlers of the control this host belongs to (checker/host.ts). The hub and every module that registers
 * get the same ones, whichever registers first.
 */
export function agentFrames(host: object): AgentFrames {
  let frames = perControl.get(host);
  if (!frames) {
    frames = new AgentFrames();
    perControl.set(host, frames);
  }
  return frames;
}

/** What the record frames tell the forwarder of records (engine/facts.ts). */
export interface RecordForwarderHooks {
  /** A record was stored: what waits is offered to the engine without waiting for the next round. */
  kick(): void;
  /** An agent's check changed what is known of its app (`key`, engine/facts.ts `appHealthKey`). */
  healthChanged(jobId: string, key: string): void;
}

export interface RecordFramesDeps {
  store: Pick<RawStore, 'job' | 'run' | 'putJob' | 'records' | 'assignments' | 'appHealth'>;
  now: () => string;
  log: Logger;
  /** Where records of engine runs go (engine/facts.ts); missing: nothing is told (unit tests). */
  forwarder?: RecordForwarderHooks | undefined;
  /** Runs `fn` as one step of the database: all of it is kept, or none. Missing: `fn` just runs (unit tests). */
  atomically?: (fn: () => void) => void;
}

export class RecordFrames {
  frames = new AgentFrames();
  /** The checker of a job that belongs to no run (a replay of a lead's plan). Missing: such a job's records are built-in. */
  checkerOfJob: ((jobId: string) => RunChecker | null) | null = null;

  constructor(private readonly d: RecordFramesDeps) {}

  private job(agentId: string, jobId: string): FrameJob {
    const j = this.d.store.job(jobId);
    return { agent_id: agentId, job_id: j.id, project_id: j.project_id, run_id: j.run_id };
  }

  /** Who checks the records of a job: the checker written on its run. Never chosen again here (I15). */
  private checkerOf(job: FrameJob): RunChecker {
    if (job.run_id) {
      const written = runChecker(this.d.store.run(job.run_id));
      // A run from before runs had a checker was never an engine run: nothing of it is forwarded.
      return written.known ? written.value : 'builtin';
    }
    return this.checkerOfJob?.(job.job_id) ?? 'builtin';
  }

  /**
   * `received` marks the frame as received (the hub advances the agent's seq); it runs in one step with the append,
   * so a crash or a failing handler between the two cannot make a resent record land twice.
   */
  async record(agentId: string, jobId: string, record: StreamRecord, received?: () => void): Promise<void> {
    const job = this.job(agentId, jobId);
    const owner: StreamOwner = { project_id: job.project_id, run_id: job.run_id, job_id: job.job_id, checker: this.checkerOf(job) };
    const at = this.d.now();
    let appended: ReturnType<RawStore['records']['append']> | undefined;
    const step = () => {
      appended = this.d.store.records.append(owner, record, at);
      received?.();
    };
    if (this.d.atomically) this.d.atomically(step);
    else step();
    const res = appended;
    if (!res) throw new Error('the record was not stored');
    const stream = streamOf(record);
    if (record.type === 'rejected' && res.stored)
      this.d.log('warn', 'an agent sent a record that did not pass its schema: stored as rejected, as sent', {
        agent_id: agentId,
        job_id: jobId,
        stream,
        record_no: res.record_no,
        kind: record.rejected.kind,
      });
    if (res.stored && res.problems.length)
      this.d.log('warn', 'a record breaks the order of its stream: stored as sent', {
        agent_id: agentId,
        job_id: jobId,
        record_no: res.record_no,
        problems: res.problems.map((p) => `${p.rule}: ${p.problem}`),
      });
    if (res.stored && owner.checker === 'engine') this.d.forwarder?.kick();
    try {
      await this.frames.get('record')?.(job, record, { stream, record_no: res.record_no, stored: res.stored });
    } catch (e) {
      this.d.log('warn', 'the module that takes records failed on one; the record is stored', {
        agent_id: agentId,
        job_id: jobId,
        stream,
        record_no: res.record_no,
        error: errorMessage(e),
      });
    }
  }

  async assignmentResult(agentId: string, jobId: string, result: AssignmentResult): Promise<void> {
    const of = this.d.store.assignments.setResult(result, this.d.now());
    if (!of.assignment)
      this.d.log('warn', 'a result for an assignment control never opened: not stored', { agent_id: agentId, job_id: jobId });
    await this.frames.get('assignmentResult')?.(this.job(agentId, jobId), result, of);
  }

  async appHealth(agentId: string, jobId: string, health: AppHealth): Promise<void> {
    // Kept under the key of the job's own app, not under the name the agent gave: names repeat across projects and
    // agents, and a check must never stand in for the check of another app (engine/facts.ts `appHealthKey`).
    const key = appHealthKey(this.d.store.job(jobId));
    const was = this.d.store.appHealth.of(key)[0];
    const kept = this.d.store.appHealth.put({ ...health, app_instance: AppInstanceId.parse(key) }, this.d.now());
    const value = health.result.known ? health.result.value : 'unknown';
    this.d.log('info', 'an agent reported the health of its app', {
      agent_id: agentId,
      job_id: jobId,
      app_instance: key,
      check: health.check,
      result: value,
      kept,
    });
    // What the instance's records say of it changed: the newest check is another, or says something else.
    const now = this.d.store.appHealth.of(key)[0];
    const changed = kept && (!was || was.check !== now?.check || JSON.stringify(was.result) !== JSON.stringify(now?.result));
    if (changed) this.d.forwarder?.healthChanged(jobId, key);
    await this.frames.get('appHealth')?.(this.job(agentId, jobId), health);
  }

  async jobOutcome(agentId: string, jobId: string, outcome: JobOutcome): Promise<void> {
    const job = this.d.store.job(jobId);
    // The first outcome stays: a job ends once, and control may have decided it before the agent's word arrived.
    if (!job.outcome) this.d.store.putJob({ ...job, outcome });
    await this.frames.get('jobOutcome')?.(this.job(agentId, jobId), outcome);
  }

  /** The assignment to offer; undefined when no module opens one. */
  async assignmentRequest(agentId: string, jobId: string): Promise<Assignment | undefined> {
    return this.frames.get('assignmentRequest')?.(this.job(agentId, jobId));
  }
}
