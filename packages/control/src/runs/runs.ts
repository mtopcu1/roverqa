// Runs, jobs and the job queue: start a run (one job per fleet slot), hand queued jobs to idle connected agents as
// durable `job.assign` frames, track job/session events, enforce timeouts and stop runs gracefully.
import {
  type AgentSession,
  type ApiBody,
  type AppAssignment,
  type ControlMessage,
  type DurableControlType,
  errorMessage,
  type Job,
  type JobAppInstance,
  type JobAssignment,
  type JobStatus as JobStatusSchema,
  type Mode,
  mayTakeSlot,
  type Persona,
  QUEUE_ORDER_SQL,
  type Run,
  type SessionBriefing,
  type VisionEndpoint,
  type WaitReason,
} from '@roverqa/shared';
import type { z } from 'zod';
import { assignmentRefs } from '../credentials/outbox.js';
import type { SecretStore } from '../credentials/store.js';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { Memory } from '../memory/memory.js';
import type { SettingsStore } from '../settings.js';
import type { RawStore } from '../store/raw.js';
import { agentFromRow, all, jobFromRow, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { badRequest, ControlError } from '../util/errors.js';
import { newId } from '../util/ids.js';
import type { PeriodicTasks } from '../util/periodic.js';
import { wired } from '../util/wired.js';
import { Dispatcher } from './dispatcher.js';

type JobStatus = z.infer<typeof JobStatusSchema>;

/** What runs need from the agent hub. */
export interface AgentLink {
  isConnected(agentId: string): boolean;
  /** Persist a durable control→agent frame in the outbox and send it if the agent is connected. */
  sendDurable<T extends DurableControlType>(agentId: string, type: T, payload: DurablePayload<T>): void;
}
/** Places queued jobs on agent hosts (supervisors start one agent container per job). See hosts/hosts.ts. */
export interface JobPlacer {
  /** Start an agent for this job on a host with a free slot. Returns the (pre-registered) agent id, or null. */
  place(job: Job): string | null;
  /** The job ended or went back to the queue; its host slot is freed once the container is gone. */
  release(jobId: string): void;
  /** Slots of the hosts that take jobs now (online, not draining), and how many of them are free. */
  capacity?(): { total: number; free: number };
}
/** App instances, one job per instance at a time (runs/app-instances.ts). */
export interface InstanceAllocator {
  /** A free instance for the job; null = it needs none; false = none free (the job stays queued). */
  pick(job: Job): JobAppInstance | null | false;
  /** JobAssignment.app for an assigned job. */
  assignmentApp(job: Job): AppAssignment | null;
  /** Fail jobs of lost agents that hold an instance. */
  sweep(): void;
}
export type { DurableControlType };
export type DurablePayload<T extends DurableControlType> = Extract<ControlMessage, { type: T }>['payload'];

const TERMINAL: JobStatus[] = ['completed', 'failed', 'cancelled'];
const ACTIVE: JobStatus[] = ['assigned', 'starting', 'running', 'paused', 'stopping'];

type StartRunBody = ApiBody<'startRun'>;
type StopReason = 'timeout' | 'manual_stop' | 'usage_cap';
/** A repro job (all its attempts) is stopped after this long; its layer counts it as inconclusive. */
export const REPRO_JOB_MAX_MINUTES = 60;
const REPRO_TIMEOUT_NOTE = 'repro timed out after';
/** A job rejected by this many different agents fails. */
export const REJECTIONS_TO_FAIL = 3;
/** A job that lost the agent running it this many times (its host went offline, its container never ran) fails. */
export const EXECUTOR_LOSSES_TO_FAIL = 3;
/** A job still `stopping` this long after stop_grace_ms fails. */
export const STOP_SLACK_MS = 2 * 60_000;

export class Runs {
  /** Called once when a run ends (final metrics snapshot). */
  onRunEnded?: (runId: string) => void;
  link: AgentLink | null = null;
  /** Repro plan for repro jobs (findings flow). */
  reproPlan: ((job: Job) => JobAssignment['repro']) | null = null;
  /** Repro cause analysis request of a layer-2/3 analysis job (findings/repro-layers.ts). */
  reproAnalysis: ((job: Job) => JobAssignment['repro_analysis']) | null = null;
  /**
   * Jobs that fail instead of going back to the queue when an agent rejects them. Repro cause analysis jobs: an
   * agent without the analysis rejects them, and requeueing would offer them to every agent (and host) in turn.
   */
  failOnReject: ((job: Job, reason: string) => boolean) | null = null;
  placer: JobPlacer | null = null;
  /** Usage caps (usage/caps.ts): evaluated on every tick, and asked before each assignment. */
  caps: { evaluate(): unknown; canDispatch(job: Job): boolean } | null = null;
  /** One app instance per job (docs/app-modes.md#one-app-per-agent). null = no allocation (tests, older setups). */
  instances: InstanceAllocator | null = null;
  /** Latest health status of a vision endpoint (health service); `fail` sends new jobs to its fallback. */
  visionHealth: ((endpointId: string) => 'ok' | 'warn' | 'fail' | 'unknown' | null) | null = null;
  /** Jobs assigned to their project's fallback vision endpoint instead of the insight endpoint (in memory). */
  private visionChoice = new Map<string, string>();
  /** Dispatch passes, one at a time (runs/dispatcher.ts). `tick()` runs one now; `dispatch.soon()` within 250 ms. */
  readonly dispatch: Dispatcher;

  constructor(
    private db: Db,
    private clock: Clock,
    private bus: EventBus,
    private store: RawStore,
    private settings: SettingsStore,
    private secrets: SecretStore,
    private memory: Memory,
    /** Records a dispatch pass that throws; null: the throw escapes (unit tests). */
    periodic: Pick<PeriodicTasks, 'wrap'> | null = null,
  ) {
    this.dispatch = new Dispatcher(() => this.pass(), periodic);
  }

  private now() {
    return this.clock.now().toISOString();
  }

  private emitRun(run: Run) {
    this.bus.publish(run.project_id, { type: 'run.updated', run });
  }
  private emitJob(job: Job) {
    this.bus.publish(job.project_id, { type: 'job.updated', job });
  }
  private saveJob(job: Job) {
    this.store.putJob(job);
    this.emitJob(job);
  }

  /** Why a run is being stopped; the first reason wins. Stored on the run row, so it survives a restart. */
  private setStopReason(runId: string, reason: StopReason): void {
    this.db.prepare('UPDATE runs SET stop_reason = ? WHERE id = ? AND stop_reason IS NULL').run(reason, runId);
  }
  private stopReason(runId: string): StopReason | null {
    return one<{ stop_reason: StopReason | null }>(this.db, 'SELECT stop_reason FROM runs WHERE id = ?', runId)?.stop_reason ?? null;
  }

  /**
   * The one place a job ends (completed, failed, cancelled). Whatever ended it, the same follow-ups run: the agent is
   * freed, the host slot and the job's claims are released, and the run ends if this was its last job. The caller
   * ticks when it is safe to (not from inside the queue loop).
   */
  private endJob(job: Job, status: 'completed' | 'failed' | 'cancelled', summary: string | null = null): Job {
    const ended: Job = { ...job, status, ended_at: this.now(), ...(summary ? { outcome_summary: summary.slice(0, 500) } : {}) };
    this.db.transaction(() => {
      this.store.putJob(ended);
      if (job.agent_id)
        this.db
          .prepare("UPDATE agents SET current_job_id = NULL, status = 'online' WHERE id = ? AND current_job_id = ?")
          .run(job.agent_id, job.id);
    })();
    this.emitJob(ended);
    this.placer?.release(job.id);
    this.memory.releaseJobClaims(job.id);
    if (job.agent_id) this.emitAgent(job.agent_id);
    if (job.run_id) this.finishRunIfDone(job.run_id);
    return ended;
  }

  // ------------------------------------------------------------------------------------------- start / stop

  startRun(projectId: string, body: StartRunBody): Run {
    const project = this.store.project(projectId);
    const settings = this.settings.get();
    if (!settings.vision_endpoints.some((e) => e.id === project.vision_roles.insight_endpoint_id)) {
      throw badRequest(`vision endpoint ${project.vision_roles.insight_endpoint_id} is not configured in settings`);
    }
    for (const entry of body.fleet) {
      if (!project.personas.some((p) => p.id === entry.persona_id))
        throw badRequest(`persona ${entry.persona_id} is not in project ${projectId}`);
      if (entry.mode.kind === 'mission' && entry.mode.timeout_minutes === null && !entry.mode.no_timeout_acknowledged) {
        throw badRequest('a mission without a timeout needs no_timeout_acknowledged (decision R4)');
      }
    }
    const t = this.clock.now().getTime();
    const run: Run = {
      id: newId('run', t),
      project_id: projectId,
      status: 'queued',
      fleet: body.fleet.map((f) => ({ ...f, count: f.count ?? 1 })) as Run['fleet'],
      build_id: body.build_id ?? null,
      changelog: body.changelog ?? null,
      file_issues: body.file_issues ?? null,
      created_at: this.now(),
      started_at: null,
      ended_at: null,
      end_reason: null,
      report: null,
    };
    this.db.transaction(() => {
      this.store.putRun(run);
      for (const entry of run.fleet) {
        for (let i = 0; i < entry.count; i++) {
          this.store.putJob({
            id: newId('job', t),
            project_id: projectId,
            run_id: run.id,
            kind: entry.mode.kind,
            persona_id: entry.persona_id,
            mode: entry.mode,
            finding_id: null,
            agent_id: null,
            status: 'queued',
            created_at: this.now(),
            started_at: null,
            ended_at: null,
            outcome_summary: null,
          });
        }
      }
    })();
    this.emitRun(run);
    this.tick();
    return this.store.run(run.id);
  }

  /** Graceful stop: queued jobs are cancelled, active ones get a durable job.stop. */
  stopRun(runId: string, reason: string): Run {
    const run = this.store.run(runId);
    if (['completed', 'failed', 'cancelled'].includes(run.status)) return run;
    this.setStopReason(runId, 'manual_stop');
    this.store.putRun({ ...run, status: 'stopping' });
    for (const job of this.store.jobsOfRun(runId)) this.stopJob(job, reason);
    this.finishRunIfDone(runId);
    const out = this.store.run(runId);
    this.emitRun(out);
    return out;
  }

  /** Usage cap on one run (CapActions): like stopRun, recorded as end_reason usage_cap. */
  stopRunForCap(runId: string, reason: string): void {
    const run = this.store.run(runId);
    if (['completed', 'failed', 'cancelled'].includes(run.status)) return;
    this.setStopReason(runId, 'usage_cap');
    this.store.putRun({ ...run, status: 'stopping' });
    for (const job of this.store.jobsOfRun(runId)) this.stopJob(job, reason);
    this.finishRunIfDone(runId);
    this.emitRun(this.store.run(runId));
  }

  /** Usage cap on the fleet (CapActions): active jobs finish their step and stop; queued jobs wait for the cap to clear. */
  stopActiveForCap(reason: string): void {
    for (const r of all<Pick<RowOf<'jobs'>, 'id'>>(
      this.db,
      `SELECT id FROM jobs WHERE status IN ('assigned', 'starting', 'running', 'paused')`,
    )) {
      const job = this.store.job(r.id);
      if (job.run_id) this.setStopReason(job.run_id, 'usage_cap');
      this.stopJob(job, reason);
    }
  }

  /**
   * Control can't take one of the job's frames (a parked poison frame, ws/hub.ts): the agent is told to stop it, and the
   * job fails now with the reason. The agent's own end status after that is ignored (the job is terminal).
   */
  failJob(jobId: string, reason: string): void {
    const job = this.store.job(jobId);
    if (TERMINAL.includes(job.status)) return;
    if (!job.agent_id) {
      this.endJob(job, 'failed', reason);
      return;
    }
    this.link?.sendDurable(job.agent_id, 'job.stop', { job_id: job.id, grace_ms: this.settings.get().timeouts.stop_grace_ms, reason });
    this.onJobStatus(job.agent_id, job.id, 'failed', reason);
  }

  private stopJob(job: Job, reason: string): void {
    if (job.status === 'queued') {
      this.endJob(job, 'cancelled');
      return;
    }
    if (!ACTIVE.includes(job.status) || job.status === 'stopping' || !job.agent_id) return;
    wired(this.link, 'runs.link').sendDurable(job.agent_id, 'job.stop', {
      job_id: job.id,
      grace_ms: this.settings.get().timeouts.stop_grace_ms,
      reason,
    });
    this.saveJob({ ...job, status: 'stopping' });
    this.db.prepare('UPDATE jobs SET stop_requested_at = ? WHERE id = ?').run(this.now(), job.id);
  }

  /** Dashboard agent command. `stop` stops the agent's current job; the others are durable agent.command frames. */
  commandAgent(agentId: string, command: 'pause' | 'resume' | 'wipe' | 'reset' | 'stop'): boolean {
    const agent = this.store.agent(agentId);
    if (!agent) throw new ControlError('not_found', `agent ${agentId} not found`);
    if (command === 'stop') {
      if (!agent.current_job_id) return false;
      this.stopJob(this.store.job(agent.current_job_id), 'stopped from the dashboard');
      return true;
    }
    wired(this.link, 'runs.link').sendDurable(agentId, 'agent.command', { command, version: null });
    return true;
  }

  // ------------------------------------------------------------------------------------------- queue

  /**
   * Agent slots right now: connected agents started by hand (one slot each; `idle` are the free ones) plus the slots
   * of hosts that take jobs. Used for the verification reserve (capacity.ts).
   */
  private capacity(idle: readonly string[]): { total: number; free: number } | null {
    // A placer that can't tell its capacity (older test doubles): no reserve.
    if (this.placer && !this.placer.capacity) return null;
    const manual = all<Pick<RowOf<'agents'>, 'id'>>(
      this.db,
      "SELECT id FROM agents WHERE status IN ('online', 'busy') AND host_id IS NULL",
    ).filter((a) => this.link?.isConnected(a.id)).length;
    const hosts = this.placer?.capacity?.() ?? { total: 0, free: 0 };
    return { total: Math.max(manual, idle.length) + hosts.total, free: idle.length + hosts.free };
  }

  /**
   * Assign queued jobs to idle connected agents, then enforce timeouts. Call on every relevant event and periodically.
   * One pass at a time behind one error boundary (runs/dispatcher.ts): a call from inside a pass runs after it.
   */
  tick(): void {
    this.dispatch.run();
  }

  private pass(): void {
    this.caps?.evaluate();
    this.instances?.sweep();
    this.assignQueued();
    this.enforceTimeouts();
  }

  private idleAgents(): string[] {
    return all<RowOf<'agents'>>(
      this.db,
      "SELECT * FROM agents WHERE status = 'online' AND current_job_id IS NULL AND host_id IS NULL ORDER BY last_heartbeat_at, id",
    )
      .map(agentFromRow)
      .filter((a) => this.link?.isConnected(a.id))
      .map((a) => a.id);
  }

  /** Why each queued job is still queued, from the last queue pass (rebuilt every tick). */
  private waits = new Map<string, WaitReason>();
  /** Set when the last pass stopped early because nothing could start: every job it didn't reach waits for an agent. */
  private fullReason: WaitReason | null = null;

  /** Why a queued job hasn't started; null when it isn't queued or the last pass didn't hold it back. */
  waitReason(jobId: string): WaitReason | null {
    return this.waits.get(jobId) ?? this.fullReason;
  }

  /** Why no agent took the job: no host online, every slot busy, or no agent free. */
  private noAgentReason(): WaitReason {
    const cap = this.placer?.capacity?.();
    const detail = !cap
      ? 'no agent is free; it starts when one connects or finishes a job'
      : cap.total === 0
        ? 'no agent is connected and no host is online (see Hosts)'
        : cap.free === 0
          ? 'every host slot is busy; it starts when a job ends'
          : 'no host could start an agent for it (see Hosts)';
    return { code: 'no_agent', detail };
  }

  private assignQueued(): void {
    this.waits = new Map();
    this.fullReason = null;
    if (!this.link) return;
    let idle = this.idleAgents();
    const slots = this.capacity(idle);
    // Nothing can start: no idle agent and no free host slot. The queue is not read.
    const full = () => slots !== null && slots.free <= 0 && idle.length === 0;
    // The queue is not read, so the jobs get their reason when asked (waitReason).
    if (full()) {
      this.fullReason = this.noAgentReason();
      return;
    }
    // Queued verification first (capacity.ts queueOrder); running jobs are never preempted.
    const queued = all<RowOf<'jobs'>>(this.db, `SELECT * FROM jobs WHERE status = 'queued' ORDER BY ${QUEUE_ORDER_SQL}`).map(jobFromRow);
    if (!queued.length) return;
    const reserves = new Map<string, number>();
    const reserveOf = (projectId: string) => {
      if (!reserves.has(projectId)) {
        let n = 0;
        try {
          n = this.store.project(projectId).reserve_verification_slots;
        } catch {
          // A removed project: no reserve (its jobs fail on assignment anyway).
        }
        reserves.set(projectId, n);
      }
      return reserves.get(projectId)!;
    };
    const wait = (job: Job, code: WaitReason['code'], detail: string) => this.waits.set(job.id, { code, detail });
    const load = this.visionLoad();
    for (const job of queued) {
      if (full()) {
        this.fullReason = this.noAgentReason();
        break;
      }
      if (this.caps && !this.caps.canDispatch(job)) {
        wait(job, 'usage_cap', 'a usage cap is stopping new jobs (Settings → Limits)');
        continue;
      }
      // Discovery and missions leave the last free slots to verification (Project.reserve_verification_slots).
      if (slots && !mayTakeSlot(job.kind, slots.free, slots.total, reserveOf(job.project_id))) {
        const n = reserveOf(job.project_id);
        if (slots.free <= 0) this.waits.set(job.id, this.noAgentReason());
        else
          wait(
            job,
            'verification_reserve',
            n === 1 ? 'the last free slot is kept for verification' : `the last ${n} free slots are kept for verification`,
          );
        continue;
      }
      // Every vision endpoint the job may use is at its Max parallel: the job waits.
      const vision = this.pickVision(job, load);
      if (vision === false) {
        wait(
          job,
          'vision_busy',
          'every vision endpoint it may use is at its Max parallel; it starts when one has room (Settings → Vision models)',
        );
        continue;
      }
      // No free app instance: the job waits; never two jobs on one app.
      const instance = this.instances ? this.instances.pick(job) : null;
      if (instance === false) {
        wait(job, 'app_instance', 'every app instance is in use; it starts when one is free (Settings → App instances)');
        continue;
      }
      const take = () => {
        if (!vision) return;
        load.set(vision.chosen, (load.get(vision.chosen) ?? 0) + 1);
        if (vision.chosen === vision.primary) this.visionChoice.delete(job.id);
        else this.visionChoice.set(job.id, vision.chosen);
      };
      const rejected = this.rejectedBy(job.id);
      const agentId = idle.find((a) => !rejected.has(a));
      if (agentId) {
        idle = idle.filter((a) => a !== agentId);
        try {
          take();
          this.assign(job, agentId, instance);
          if (slots) slots.free--;
        } catch (e) {
          this.failUnassignable(job, e);
          idle.push(agentId);
        }
        continue;
      }
      // No idle agent: start a fresh one on a host (its job.assign waits in the outbox until it says hello).
      const placed = this.placer?.place(job);
      if (!placed) {
        if (idle.length > 0) wait(job, 'rejected', 'every free agent rejected it; waiting for another agent');
        else this.waits.set(job.id, this.noAgentReason());
        continue;
      }
      if (slots) slots.free--;
      try {
        take();
        this.assign(job, placed, instance);
      } catch (e) {
        this.placer!.release(job.id);
        this.failUnassignable(job, e);
      }
    }
  }

  /** The vision endpoint a job uses: its project's insight endpoint, or the fallback control picked for it. */
  private visionEndpointOf(job: Job): string | null {
    const chosen = this.visionChoice.get(job.id);
    if (chosen) return chosen;
    try {
      return this.store.project(job.project_id).vision_roles.insight_endpoint_id;
    } catch {
      return null;
    }
  }

  /** Active jobs per vision endpoint (the endpoint's "slots" in use). */
  visionLoad(): Map<string, number> {
    const load = new Map<string, number>();
    const active = new Set<string>();
    for (const r of all<Pick<RowOf<'jobs'>, 'id'>>(
      this.db,
      `SELECT id FROM jobs WHERE status IN (${ACTIVE.map(() => '?').join(', ')})`,
      ...ACTIVE,
    )) {
      const job = this.store.job(r.id);
      active.add(job.id);
      const ep = this.visionEndpointOf(job);
      if (ep) load.set(ep, (load.get(ep) ?? 0) + 1);
    }
    for (const id of this.visionChoice.keys()) if (!active.has(id)) this.visionChoice.delete(id);
    return load;
  }

  /**
   * Which vision endpoint a queued job gets (VisionEndpoint.max_concurrent_agents / fallback_endpoint_id): the
   * project's insight endpoint while it has a free slot and doesn't fail its health check, else its fallback when that
   * one is healthy and has room. false: every candidate is full, the job waits. null: no endpoint to gate on (the
   * assignment itself reports a missing endpoint).
   */
  private pickVision(job: Job, load: Map<string, number>): { primary: string; chosen: string } | false | null {
    let primaryId: string;
    try {
      primaryId = this.store.project(job.project_id).vision_roles.insight_endpoint_id;
    } catch {
      return null;
    }
    const endpoints = this.settings.get().vision_endpoints;
    const byId = (id: string | null) => endpoints.find((e) => e.id === id) ?? null;
    const primary = byId(primaryId);
    if (!primary) return null;
    const room = (ep: VisionEndpoint) => (load.get(ep.id) ?? 0) < ep.max_concurrent_agents;
    const failing = (ep: VisionEndpoint) => this.visionHealth?.(ep.id) === 'fail';
    const fallback = primary.fallback_endpoint_id !== primary.id ? byId(primary.fallback_endpoint_id) : null;
    const useFallback = { primary: primary.id, chosen: fallback?.id ?? primary.id };
    // A failing endpoint with a healthy fallback: jobs go to the fallback, or wait for a slot there.
    if (failing(primary) && fallback && !failing(fallback)) return room(fallback) ? useFallback : false;
    if (room(primary)) return { primary: primary.id, chosen: primary.id };
    if (fallback && !failing(fallback) && room(fallback)) return useFallback;
    return false;
  }

  /**
   * A job that can't be assigned (e.g. its persona was removed) fails on its own; it must not throw out of tick(),
   * which runs inside agent frame handling and on a timer.
   */
  /** Agents that rejected this job (job_rejections): it isn't offered to them again. */
  private rejectedBy(jobId: string): Set<string> {
    return new Set(
      all<{ agent_id: string }>(this.db, 'SELECT agent_id FROM job_rejections WHERE job_id = ?', jobId).map((r) => r.agent_id),
    );
  }

  private failUnassignable(job: Job, e: unknown): void {
    this.endJob(job, 'failed', `cannot assign: ${errorMessage(e)}`);
  }

  private assign(job: Job, agentId: string, instance: JobAppInstance | null = null): void {
    const assigned: Job = {
      ...job,
      agent_id: agentId,
      status: 'assigned',
      app_instance: instance,
      // The "waiting for another agent" note of an earlier rejection is no longer true.
      ...(job.outcome_summary?.startsWith('rejected by ') ? { outcome_summary: null } : {}),
    };
    const payload = this.assignment(assigned);
    // The job.assign outbox row is written in the same transaction: if it can't be, nothing changed (the agent stays
    // free and the job queued, then fails as unassignable), instead of a busy agent holding a job it never got.
    this.db.transaction(() => {
      this.store.putJob(assigned);
      this.db.prepare("UPDATE agents SET current_job_id = ?, status = 'busy' WHERE id = ?").run(job.id, agentId);
      if (job.run_id) {
        const run = this.store.run(job.run_id);
        if (run.status === 'queued') this.store.putRun({ ...run, status: 'running', started_at: this.now() });
      }
      wired(this.link, 'runs.link').sendDurable(agentId, 'job.assign', payload);
    })();
    this.emitJob(assigned);
    if (job.run_id) this.emitRun(this.store.run(job.run_id));
    this.emitAgent(agentId);
  }

  private emitAgent(agentId: string) {
    const a = this.store.agent(agentId);
    if (a)
      this.bus.publish(null, {
        type: 'agent.updated',
        agent: a,
        status: a.status === 'busy' ? 'busy' : a.status === 'paused' ? 'paused' : 'idle',
      });
  }

  /** Everything an agent needs for one job (JobAssignment). Repro jobs (W2) add `repro`. */
  assignment(job: Job): JobAssignment {
    const project = this.store.project(job.project_id);
    const settings = this.settings.get();
    const persona = project.personas.find((p) => p.id === job.persona_id);
    if (!persona) throw badRequest(`persona ${job.persona_id} not found`);
    const endpoint = (id: string | null) => settings.vision_endpoints.find((e) => e.id === id) ?? null;
    const insight = endpoint(this.visionChoice.get(job.id) ?? project.vision_roles.insight_endpoint_id);
    if (!insight) throw badRequest(`vision endpoint ${project.vision_roles.insight_endpoint_id} is not configured`);
    const run = job.run_id ? this.store.run(job.run_id) : null;
    const brain = { ...settings.brain, model: persona.brain_model ?? settings.brain.model };
    const vision = { insight, locate: endpoint(project.vision_roles.locate_endpoint_id), cost: settings.vision_cost };
    return {
      job,
      persona,
      brain,
      vision,
      // Resolved here, at the point of use; the outbox copy has them stripped (credentials/outbox.ts).
      secrets: this.secrets.jobSecrets(assignmentRefs({ brain, vision })),
      timeouts: settings.timeouts,
      briefing: this.briefing(job, persona),
      credentials: this.secrets.values(job.project_id),
      pinning: { frozen_clock: project.pinning.frozen_clock, data_seed: project.pinning.data_seed, build_id: run?.build_id ?? null },
      repro: job.kind === 'repro' ? wired(this.reproPlan, 'runs.reproPlan')(job) : null,
      repro_analysis: job.kind === 'repro' ? wired(this.reproAnalysis, 'runs.reproAnalysis')(job) : null,
      ...(this.instances ? { app: this.instances.assignmentApp(job) } : {}),
    };
  }

  /** Session briefing snapshot from memory (spec §6.2a). Steering refinements are W2. */
  briefing(job: Job, persona: Persona): SessionBriefing {
    const project = this.store.project(job.project_id);
    const recall = this.memory.recall({ job_id: job.id });
    const mode = job.mode as Mode | null;
    return {
      project_name: project.name,
      persona_prompt: persona.system_prompt,
      mode: job.kind,
      mission_goal: mode?.kind === 'mission' ? mode.goal : null,
      handover_summary: null,
      known_screens: recall.screens,
      least_visited: recall.screens.slice(0, 5).map((s) => s.name),
      flows_tested: recall.flows_tested.map((f) => f.intent),
      open_findings: recall.open_findings.map((f) => f.title),
      known_limits: project.known_limits,
      vocabulary: recall.vocabulary,
      credential_refs: this.secrets.list(job.project_id).map((c) => `{{cred:${c.name}}}`),
      // Steering brief (spec §21.10): known areas, gaps, open suspects, other agents' targets.
      ...this.memory.steering.brief(job.id),
    };
  }

  private deadline(job: Job): number | null {
    const mode = job.mode;
    const start = job.started_at ?? null;
    // A repro job has no mode, but must end: a hung browser, brain or vision call would hold the finding in
    // repro_running and the agent for good. Its layer counts the stopped job as inconclusive, never not reproduced.
    if (job.kind === 'repro' && start) return Date.parse(start) + REPRO_JOB_MAX_MINUTES * 60_000;
    if (!mode || !start) return null;
    const minutes = mode.kind === 'mission' ? mode.timeout_minutes : mode.end.kind === 'manual' ? null : mode.end.minutes;
    return minutes == null ? null : Date.parse(start) + minutes * 60_000;
  }

  private enforceTimeouts(): void {
    const now = this.clock.now().getTime();
    // An agent that never confirms a stop (hung, or gone after acking job.stop while still heartbeating) would hold
    // its job, slot and run forever: fail the job once the stop grace and 2 minutes have passed.
    const stopLimit = this.settings.get().timeouts.stop_grace_ms + STOP_SLACK_MS;
    for (const r of all<Pick<RowOf<'jobs'>, 'id' | 'stop_requested_at'>>(
      this.db,
      "SELECT id, stop_requested_at FROM jobs WHERE status = 'stopping'",
    )) {
      if (!r.stop_requested_at) {
        // Stopping since before this column existed: count from now.
        this.db.prepare('UPDATE jobs SET stop_requested_at = ? WHERE id = ?').run(this.now(), r.id);
        continue;
      }
      if (now - Date.parse(r.stop_requested_at) < stopLimit) continue;
      const job = this.store.job(r.id);
      this.endJob(job, 'failed', `agent did not stop within ${Math.round(stopLimit / 1000)} s`);
    }
    for (const r of all<Pick<RowOf<'jobs'>, 'id'>>(this.db, `SELECT id FROM jobs WHERE status IN ('starting', 'running', 'paused')`)) {
      const job = this.store.job(r.id);
      const d = this.deadline(job);
      if (d !== null && now >= d) {
        if (job.run_id) this.setStopReason(job.run_id, 'timeout');
        this.stopJob(job, 'timeout');
        if (job.kind === 'repro')
          this.db
            .prepare('UPDATE jobs SET outcome_summary = ? WHERE id = ?')
            .run(`${REPRO_TIMEOUT_NOTE} ${REPRO_JOB_MAX_MINUTES} min`, job.id);
      }
    }
  }

  // ------------------------------------------------------------------------------------------- agent events

  onJobAccepted(agentId: string, jobId: string): void {
    const job = this.store.job(jobId);
    if (job.agent_id !== agentId || job.status !== 'assigned') return;
    this.saveJob({ ...job, status: 'starting', started_at: job.started_at ?? this.now() });
  }

  onJobRejected(agentId: string, jobId: string, reason: string): void {
    const job = this.store.job(jobId);
    if (job.agent_id !== agentId) return;
    // A paused agent takes the job after "resume": don't rule it out for this job, just stop offering it work.
    const paused = reason === 'agent paused';
    if (!paused)
      this.db
        .prepare(
          'INSERT INTO job_rejections (job_id, agent_id, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET reason = excluded.reason, at = excluded.at',
        )
        .run(jobId, agentId, reason.slice(0, 500), this.now());
    const rejections = paused ? 0 : this.rejectedBy(jobId).size;
    if (!paused && (this.failOnReject?.(job, reason) ?? false)) {
      this.endJob(job, 'failed', `rejected: ${reason}`);
    } else if (rejections >= REJECTIONS_TO_FAIL) {
      // The same rejection from several agents is about the job, not the agent: requeueing would never end.
      this.endJob(job, 'failed', `rejected by every agent (${rejections}): ${reason}`);
    } else {
      // Shown on the queued job: why it is waiting again.
      const why = paused ? null : `rejected by ${rejections} agent${rejections === 1 ? '' : 's'}: ${reason}; waiting for another agent`;
      this.requeue(job, agentId, why, paused ? 'paused' : 'online');
    }
    this.tick();
  }

  /**
   * The agent running the job is gone without refusing it: its host went offline, its container did not start or
   * never appeared, or it restarted without the job. The job goes back to the queue. This is not a rejection (the
   * agent did not refuse the job), so it is counted apart and fails only after EXECUTOR_LOSSES_TO_FAIL losses.
   */
  onExecutorLost(agentId: string, jobId: string, reason: string): void {
    const job = this.store.job(jobId);
    if (job.agent_id !== agentId || TERMINAL.includes(job.status)) return;
    this.db
      .prepare('INSERT INTO job_executor_losses (job_id, agent_id, reason, at) VALUES (?, ?, ?, ?)')
      .run(jobId, agentId, reason.slice(0, 500), this.now());
    const losses = this.executorLosses(jobId);
    const lost = `lost its agent ${losses} time${losses === 1 ? '' : 's'}: ${reason}`;
    if (losses >= EXECUTOR_LOSSES_TO_FAIL) this.endJob(job, 'failed', lost);
    else this.requeue(job, agentId, `${lost}; waiting to start again`, 'online');
    this.tick();
  }

  /** How many times the job lost the agent running it (job_executor_losses). */
  executorLosses(jobId: string): number {
    return one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM job_executor_losses WHERE job_id = ?', jobId)?.n ?? 0;
  }

  /** Back to the queue: the agent is freed (as `agentStatus`), `why` (if any) is shown on the waiting job. */
  private requeue(job: Job, agentId: string, why: string | null, agentStatus: 'online' | 'paused'): void {
    this.placer?.release(job.id);
    this.db.transaction(() => {
      this.store.putJob({
        ...job,
        status: 'queued',
        agent_id: null,
        app_instance: null,
        ...(why ? { outcome_summary: why.slice(0, 500) } : {}),
      });
      this.db
        .prepare('UPDATE agents SET current_job_id = NULL, status = ? WHERE id = ? AND current_job_id = ?')
        .run(agentStatus, agentId, job.id);
    })();
    this.emitJob(this.store.job(job.id));
    this.emitAgent(agentId);
  }

  onJobStatus(agentId: string, jobId: string, status: JobStatus, detail: string | null): void {
    const job = this.store.job(jobId);
    if (job.agent_id !== agentId || TERMINAL.includes(job.status)) return;
    if (TERMINAL.includes(status)) {
      // Keep control's own reason for a stop (a repro deadline) and add what the agent said.
      const note = job.status === 'stopping' && job.outcome_summary?.startsWith(REPRO_TIMEOUT_NOTE) ? job.outcome_summary : null;
      const summary = note ? `${note}${detail ? ` (${detail})` : ''}` : detail;
      this.endJob(job, status as 'completed' | 'failed' | 'cancelled', summary);
      this.tick();
      return;
    }
    const next: Job = { ...job, status };
    if (!next.started_at && ['starting', 'running'].includes(status)) next.started_at = this.now();
    this.saveJob(next);
  }

  onSessionStarted(s: AgentSession): void {
    this.store.putSession(s);
  }

  onSessionEnded(p: {
    session_id: string;
    ended_at: string;
    end_reason: AgentSession['end_reason'];
    continuations: number;
    peak_context_tokens: number;
  }): void {
    const s = this.store.session(p.session_id);
    this.store.putSession({
      ...s,
      ended_at: p.ended_at,
      end_reason: p.end_reason,
      continuations: p.continuations,
      peak_context_tokens: p.peak_context_tokens,
    });
  }

  /** Agent went offline: nothing is reassigned (it resumes with its buffer), but the dashboard sees it. */
  onAgentOffline(agentId: string): void {
    this.emitAgent(agentId);
  }

  // ------------------------------------------------------------------------------------------- run end

  private finishRunIfDone(runId: string): void {
    const run = this.store.run(runId);
    if (['completed', 'failed', 'cancelled'].includes(run.status)) return;
    const jobs = this.store.jobsOfRun(runId);
    if (jobs.length === 0 || !jobs.every((j) => TERMINAL.includes(j.status))) return;
    const reason = this.stopReason(runId);
    const allFailed = jobs.every((j) => j.status === 'failed');
    const neverStarted = jobs.every((j) => j.status === 'cancelled' && !j.started_at);
    const done: Run = {
      ...run,
      status: allFailed ? 'failed' : neverStarted ? 'cancelled' : 'completed',
      ended_at: this.now(),
      end_reason: allFailed ? 'error' : (reason ?? 'done'),
      report: this.report(runId),
    };
    this.store.putRun(done);
    this.onRunEnded?.(runId);
    this.emitRun(done);
  }

  report(runId: string): NonNullable<Run['report']> {
    const sessions = all<{ id: string }>(
      this.db,
      'SELECT s.id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE j.run_id = ?',
      runId,
    ).map((r) => r.id);
    const inSessions = `(${sessions.map(() => '?').join(',') || "''"})`;
    const visited = one<{ n: number }>(
      this.db,
      `SELECT COUNT(DISTINCT m.screen_id) AS n FROM observations o JOIN screen_members m ON m.observation_id = o.id WHERE o.session_id IN ${inSessions}`,
      ...sessions,
    )!.n;
    const discovered = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM screens s JOIN observations o ON o.id = s.canonical_observation_id WHERE o.session_id IN ${inSessions}`,
      ...sessions,
    )!.n;
    // Flows of the run's project that name one of its sessions.
    const flows = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM flows f
        WHERE f.project_id = (SELECT project_id FROM runs WHERE id = ?)
          AND EXISTS (SELECT 1 FROM json_each(f.session_ids_json) s WHERE s.value IN ${inSessions})`,
      runId,
      ...sessions,
    )!.n;
    const steps = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM steps WHERE run_id = ?', runId)!.n;
    const findings = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM findings WHERE reported_session_id IN ${inSessions}`,
      ...sessions,
    )!.n;
    const tokens = (source: string) => {
      const r = one<{ i: number; o: number; cr: number; cw: number; n: number }>(
        this.db,
        `SELECT COALESCE(SUM(input_tokens),0) AS i, COALESCE(SUM(output_tokens),0) AS o, COALESCE(SUM(cache_read_tokens),0) AS cr,
                COALESCE(SUM(cache_write_tokens),0) AS cw, COUNT(*) AS n
           FROM usage_records u JOIN jobs j ON j.id = u.job_id WHERE j.run_id = ? AND u.source = ?`,
        runId,
        source,
      )!;
      return { input: r.i, output: r.o, cache_read: r.cr, cache_write: r.cw, calls: r.n };
    };
    const outcomes = this.store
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
}
