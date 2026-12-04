// App instances (docs/app-modes.md#one-app-per-agent): a project's copies of the app under test, each handed to
// exactly one job at a time, so no two agents ever share one app. An instance is held while a job that has it is
// active (assigned … stopping); the job row is the lease, so a job that ends (completed, failed, cancelled, or back to
// the queue) frees it with no separate release step. Instances are keyed by URL (scheme, host, port), across
// projects: two projects pointing at one app still never run two jobs on it.
import {
  type AppAssignment,
  type AppInstance,
  type AppInstanceCheck,
  type AppInstanceList,
  appInstanceKey,
  appInstances,
  DEFAULT_APP_INSTANCE_ID,
  type Job,
  type JobAppInstance,
  type ProjectConfig,
  type TerminalJobStatus,
} from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import type { FetchFn } from '../health/checks.js';
import { type AppHealthDecision, InstanceHealth, type JobToStop } from '../health/instances.js';
import type { RawStore } from '../store/raw.js';
import { all, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { conflict, notFound } from '../util/errors.js';

/** Job statuses that hold an instance. */
export const HOLDING_STATUSES = ['assigned', 'starting', 'running', 'paused', 'stopping'] as const;
const HOLDING_SQL = `(${HOLDING_STATUSES.map((s) => `'${s}'`).join(', ')})`;

export interface AppInstancesDeps {
  db: Db;
  store: RawStore;
  clock: Clock;
  /** HTTP client for the dashboard's Check (tests inject a fake). */
  fetch: FetchFn;
  /** Jobs without a browser (repro cause analysis) take no instance. Default: every job needs one. */
  needsApp?: (job: Job) => boolean;
  /**
   * A job whose agent is lost (offline longer than lostAfterMs): stop it and fail it, which frees its instance.
   * Wired to Runs by control (context.ts).
   */
  onLost?: (job: { id: string; agent_id: string }, detail: string) => void;
  /** Offline this long = lost. Default LOST_AGENT_MS. */
  lostAfterMs?: number;
}

/**
 * An agent offline this long has lost its job: control fails the job and frees its app instance. Shorter outages are
 * normal (the agent buffers and resumes), so the instance stays held meanwhile and no other job gets that app.
 */
export const LOST_AGENT_MS = 10 * 60_000;

interface Holder {
  id: string;
  kind: Job['kind'];
  agent_id: string | null;
  run_id: string | null;
  instance: JobAppInstance;
}

/** Instances a job of this kind may use: repro jobs never take a discovery-only instance, and the other way round. */
export function servesJob(i: AppInstance, kind: Job['kind']): boolean {
  if (i.serves === 'all') return true;
  return kind === 'repro' ? i.serves === 'verification' : i.serves === 'discovery';
}

export class AppInstances {
  /** When this control started: agents get lostAfterMs from here to reconnect after a restart, as hosts do. */
  private readonly startedAt: number;

  /**
   * The health of the instances (health/instances.ts): a job gets a healthy instance before one a check failed on,
   * every pass reads what the engine said about the start screens of running jobs, and the end of a job on an
   * unhealthy instance is decided there.
   */
  readonly health: InstanceHealth;

  constructor(private readonly d: AppInstancesDeps) {
    this.startedAt = d.clock.now().getTime();
    this.health = new InstanceHealth({ db: d.db, store: d.store, clock: d.clock });
  }

  /** Active jobs holding an instance, by instance key (URL). */
  holders(): Map<string, Holder> {
    const out = new Map<string, Holder>();
    for (const r of all<Pick<RowOf<'jobs'>, 'id' | 'kind' | 'agent_id' | 'run_id'> & { app_instance_json: string }>(
      this.d.db,
      `SELECT id, kind, agent_id, run_id, app_instance_json FROM jobs WHERE status IN ${HOLDING_SQL} AND app_instance_json IS NOT NULL`,
    )) {
      const instance = JSON.parse(r.app_instance_json) as JobAppInstance;
      out.set(appInstanceKey(instance.url), { id: r.id, kind: r.kind as Job['kind'], agent_id: r.agent_id, run_id: r.run_id, instance });
    }
    return out;
  }

  /** Dashboard view: the project's instances and the job holding each. */
  list(projectId: string): AppInstanceList {
    const p = this.d.store.project(projectId);
    const holders = this.holders();
    const configured = (p.target.instances ?? []).length > 0;
    const instances = appInstances(p.target).map((instance) => {
      const h = holders.get(appInstanceKey(instance.url));
      return {
        instance,
        implicit: !configured,
        job: h ? { id: h.id, kind: h.kind, agent_id: h.agent_id, run_id: h.run_id } : null,
      };
    });
    const waiting =
      instances.length > 0 && instances.every((i) => i.job)
        ? all<Pick<RowOf<'jobs'>, 'id'>>(this.d.db, "SELECT id FROM jobs WHERE project_id = ? AND status = 'queued'", projectId).length
        : 0;
    return { mode: p.target.app_mode ?? 'at_url', instances, waiting_jobs: waiting };
  }

  private instance(p: ProjectConfig, instanceId: string): AppInstance {
    const i = appInstances(p.target).find((x) => x.id === instanceId);
    if (!i) throw notFound('app instance', instanceId);
    return i;
  }

  /**
   * The dashboard's Check: reset the instance from control, then load its URL. Refused while a job holds it. Control
   * often doesn't reach an app that only the agents reach (or can't run a reset command, which runs on the agent):
   * that is `warn`, not `fail`.
   */
  async check(projectId: string, instanceId: string): Promise<AppInstanceCheck> {
    const p = this.d.store.project(projectId);
    const i = this.instance(p, instanceId);
    const h = this.holders().get(appInstanceKey(i.url));
    if (h) throw conflict(`app instance ${i.id} is in use by job ${h.id}: a reset now would pull the app from under its agent`);
    const t0 = Date.now();
    const done = (status: AppInstanceCheck['status'], detail: string, reset: number | null, app: number | null): AppInstanceCheck => ({
      instance_id: i.id,
      status,
      detail,
      reset_status: reset,
      app_status: app,
      duration_ms: Date.now() - t0,
      checked_at: this.d.clock.now().toISOString(),
    });
    let resetStatus: number | null = null;
    if (i.reset_url) {
      try {
        let res = await this.d.fetch(i.reset_url, { method: 'POST', signal: AbortSignal.timeout(30_000) });
        if (res.status === 405) res = await this.d.fetch(i.reset_url, { signal: AbortSignal.timeout(30_000) });
        resetStatus = res.status;
        if (!res.ok) return done('fail', `reset ${i.reset_url} answered ${res.status}`, resetStatus, null);
      } catch (e) {
        return done('warn', `reset URL not reachable from control (${errText(e)}); agents may still reach it`, null, null);
      }
    }
    let appStatus: number | null = null;
    try {
      const res = await this.d.fetch(i.url, { signal: AbortSignal.timeout(10_000) });
      appStatus = res.status;
      if (res.status >= 400) return done('fail', `app answered ${res.status} after the reset`, resetStatus, appStatus);
    } catch (e) {
      return done('warn', `app not reachable from control (${errText(e)}); agents may still reach it`, resetStatus, null);
    }
    if (i.reset_url) return done('ok', `reset answered ${resetStatus}, app answered ${appStatus}`, resetStatus, appStatus);
    if (i.reset_command)
      return done('warn', `app answered ${appStatus}; the reset command runs on the agent, control can't check it`, null, appStatus);
    return done('warn', `app answered ${appStatus}, but no reset is set: sessions start on whatever state the app is in`, null, appStatus);
  }

  // ------------------------------------------------------------------------------------------- allocation

  /**
   * Pick a free instance for a queued job: `null` when the job needs none (App inside the agent, no app URL, a job
   * without a browser), `false` when every instance it may use is held (the job waits in the queue). Repro jobs prefer
   * `verification` instances, others `discovery` ones; `all` instances serve both. An instance a health check failed on
   * is taken only when no other is free. Taking it is writing it on the job
   * row together with the assignment (Runs.assign), in the same tick: the next pick sees it as held.
   */
  pick(job: Job): JobAppInstance | null | false {
    if (this.d.needsApp && !this.d.needsApp(job)) return null;
    const p = this.d.store.project(job.project_id);
    const list = appInstances(p.target).filter((i) => servesJob(i, job.kind));
    if (appInstances(p.target).length === 0) return null;
    const held = this.holders();
    const own = job.kind === 'repro' ? 'verification' : 'discovery';
    const sick = (i: AppInstance) => (this.health.unhealthy(p.id, i.id) ? 1 : 0);
    // A fresh instance is one no check failed on, when there is one; the agent resets whichever it gets.
    const free = list.filter((i) => !held.has(appInstanceKey(i.url))).sort((a, b) => sick(a) - sick(b) || rank(a, own) - rank(b, own));
    const i = free[0];
    return i ? { id: i.id, url: i.url } : false;
  }

  /** What the agent gets as JobAssignment.app for this job (its instance's URL and reset), or null for older paths. */
  assignmentApp(job: Job): AppAssignment | null {
    const p = this.d.store.project(job.project_id);
    if (p.target.app_mode === 'inside_agent' || !job.app_instance) {
      // The agent's own app; it still resets it at every session start (on localhost for App inside the agent).
      return { instance_id: null, url: null, reset: { url: p.target.reset_url ?? null, command: p.target.reset_command ?? null } };
    }
    const held = job.app_instance;
    const i = appInstances(p.target).find((x) => x.id === held.id) ?? appInstances(p.target).find((x) => x.url === held.url);
    return {
      instance_id: held.id,
      url: held.url,
      reset:
        i && i.url === held.url
          ? { url: i.reset_url, command: i.reset_command }
          : held.id === DEFAULT_APP_INSTANCE_ID
            ? { url: p.target.reset_url ?? null, command: p.target.reset_command ?? null }
            : { url: null, command: null },
    };
  }

  /**
   * Fail the active jobs of lost agents (offline longer than lostAfterMs), so their instance (if they hold one) is
   * freed and their run can end. Jobs without an instance (App inside the agent, a job without a browser) count too:
   * nothing else ends them. Agents on hosts are also caught by the host's reconcile; this covers the rest. Offline
   * time counts from no earlier than control's start: time control itself was down is not the agent's fault.
   */
  sweep(): JobToStop[] {
    const stop = this.health.review();
    if (!this.d.onLost) return stop;
    const cutoff = this.d.clock.now().getTime() - (this.d.lostAfterMs ?? LOST_AGENT_MS);
    const minutes = Math.round((this.d.lostAfterMs ?? LOST_AGENT_MS) / 60_000);
    for (const j of all<Pick<RowOf<'jobs'>, 'id' | 'app_instance_json'> & { agent_id: string; since: string }>(
      this.d.db,
      // An offline agent that never sent a heartbeat counts from when its job started.
      `SELECT j.id, j.agent_id, j.app_instance_json, COALESCE(a.last_heartbeat_at, j.started_at, j.created_at) AS since
        FROM jobs j JOIN agents a ON a.id = j.agent_id
        WHERE j.status IN ${HOLDING_SQL} AND a.status = 'offline'
        ORDER BY j.created_at, j.id`,
    )) {
      if (Math.max(Date.parse(j.since), this.startedAt) > cutoff) continue;
      const instance = j.app_instance_json ? (JSON.parse(j.app_instance_json) as JobAppInstance) : null;
      this.d.onLost(
        { id: j.id, agent_id: j.agent_id },
        `agent lost: offline for more than ${minutes} min${instance ? `; app instance ${instance.id} is freed for other jobs` : ''}`,
      );
    }
    return stop;
  }

  /** Control's wiring hook (checker/host.ts): the health of the instances takes the agents' `app.health` frames. */
  register(host: Pick<CheckerHost, 'checkers'>): void {
    this.health.register(host);
  }

  /** An agent said how its job ended: what follows instead when the job's instance failed a health check, or null. */
  ended(job: Job, status: TerminalJobStatus): AppHealthDecision | null {
    return this.health.ended(job, status);
  }
}

function rank(i: AppInstance, own: AppInstance['serves']): number {
  return i.serves === own ? 0 : 1;
}

function errText(e: unknown): string {
  const err = e as Error & { cause?: { code?: string } };
  return err.cause?.code ?? err.message ?? String(e);
}
