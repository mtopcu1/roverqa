// App instances (docs/app-modes.md#one-app-per-agent): a project's copies of the app under test, each handed to
// exactly one job at a time, so no two agents ever share one app. An instance is held while a job that has it is
// active (assigned … stopping); the job row is the lease, so a job that ends (completed, failed, cancelled, or back to
// the queue) frees it with no separate release step. Instances are keyed by URL (scheme, host, port), across
// projects: two projects pointing at one app still never run two jobs on it.
import {
  type AppInstance,
  type AppInstanceCheck,
  type AppInstanceList,
  appInstanceKey,
  appInstances,
  type Job,
  type JobAppInstance,
  type ProjectConfig,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { FetchFn } from '../health/checks.js';
import type { RawStore } from '../store/raw.js';
import { all, type Row } from '../store/rows.js';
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
}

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
  constructor(private readonly d: AppInstancesDeps) {}

  /** Active jobs holding an instance, by instance key (URL). */
  holders(): Map<string, Holder> {
    const out = new Map<string, Holder>();
    for (const r of all<Row>(
      this.d.db,
      `SELECT id, kind, agent_id, run_id, app_instance_json FROM jobs WHERE status IN ${HOLDING_SQL} AND app_instance_json IS NOT NULL`,
    )) {
      const instance = JSON.parse(r.app_instance_json) as JobAppInstance;
      out.set(appInstanceKey(instance.url), { id: r.id, kind: r.kind, agent_id: r.agent_id, run_id: r.run_id, instance });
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
        ? all<Row>(this.d.db, "SELECT id FROM jobs WHERE project_id = ? AND status = 'queued'", projectId).length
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
}

function errText(e: unknown): string {
  const err = e as Error & { cause?: { code?: string } };
  return err.cause?.code ?? err.message ?? String(e);
}
