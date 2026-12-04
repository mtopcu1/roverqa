// The health of app instances, in one place (docs/reference/hosts.md#app-health). The last check of each kind per
// instance is kept in the database (store/app-health.ts), so it is still there after a restart. Three sources feed it:
// the hosts (`reachable`), the agent's start check (`reachable` and `start_screen`, stored as they arrive by
// ws/records.ts and handed here as the `app.health` frame, `agentCheck`), and on engine runs the engine's answer
// about the screen a stream starts on.
//
// What follows from an unhealthy instance is decided here and nowhere else, and only from a check: the agent's
// `app.health` that says unhealthy, or the engine's answer. What the agent writes on its `job.status` (its words, a
// typed error) never decides it; a job that ends blocked without a failed check ends blocked, as said.
// - the job is taken off it and goes back to the queue, to start again on a fresh instance;
// - nothing the job sent from it becomes a lead, whenever the lead comes: a lead control already has is closed with
//   the reason whatever its status (also one a check confirmed), its open check stops and the replay nobody has taken
//   is cancelled; a lead the checker sends later is stored closed (`leadDiscarded`, asked by engine/leads.ts);
// - after FRESH_INSTANCES_TO_BLOCK fresh instances in a row failed too, the job ends blocked with the check that failed;
// - two instances in a row that start on the same screen the project does not know mean the app changed, not the
//   instance: the second one is healthy.
//
// A host's failed reach has one consequence: the instance is placed last when a job needs one (runs/app-instances.ts
// `pick`) and shows on the Health page. It never takes a running job off the instance, and never ends one: the agent
// on the instance checks the app it is on, and that check decides.
import {
  type AppHealth,
  type AppHealthResult,
  AppInstanceId,
  appInstances,
  appHealthKey as appKey,
  type InfraError,
  isTerminalJobStatus,
  type Job,
  known,
  type Logger,
  type TerminalJobStatus,
} from '@roverqa/shared';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import { appHealthKey, streamInstance } from '../engine/facts.js';
import type { RawStore } from '../store/raw.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { agentFrames } from '../ws/records.js';

/** Fresh instances that may fail in a row before the job ends blocked. */
export const FRESH_INSTANCES_TO_BLOCK = 2;

/** The source written on a check control made from the engine's answer about a start screen. */
export const START_SCREEN_SOURCE = 'start_screen_answer';
/** The source written on a host's reach of the app. */
export const HOST_REACH_SOURCE = 'host_reach';
/** Why a lead of a discarded stream is closed. */
export const DISCARDED_LEAD_REASON = 'app_unhealthy';

const CHECK_WORDS = { reachable: 'reachable', start_screen: 'start screen' } as const;
/** What the agent's own check found, when it says unhealthy: the words a failure keeps and the job shows. */
export const AGENT_CHECK_FAILED = {
  reachable: 'the app did not answer the agent',
  start_screen: 'the app showed a blank start screen',
} as const;
const ACTIVE_SQL = "('assigned', 'starting', 'running', 'paused')";

type Check = AppHealth['check'];

/** One failed check of a job's instance, as it is kept here. */
export interface InstanceFailure {
  check: Check;
  detail: string;
  at: string;
}
/** The check a stored failure names. */
const checkOf = (kind: string): Check => (kind === 'start_screen' ? 'start_screen' : 'reachable');
type FailureRow = RowOf<'app_health_failures'>;

/** What to do with a job whose app instance failed a check, instead of ending it as its agent said. */
export type AppHealthDecision =
  /** Back to the queue, for a fresh instance. `why` is shown on the waiting job. */
  | { type: 'again'; why: string }
  /** The job ends blocked: fresh instances failed too. `summary` names the check. */
  | { type: 'blocked'; summary: string; infra: InfraError };

/** A running job to stop, and why. */
export interface JobToStop {
  jobId: string;
  reason: string;
}

/** An instance with a check that says unhealthy: what the Health page lists. */
export interface UnhealthyInstance {
  project_id: string;
  instance_id: string;
  url: string;
  check: AppHealth;
  /** What failed, in words, when a job was taken off the instance for it. */
  detail: string | null;
}

export interface InstanceHealthDeps {
  db: Db;
  store: Pick<RawStore, 'appHealth' | 'job' | 'putJob' | 'run' | 'records' | 'leads' | 'project' | 'projects'>;
  clock: Clock;
  log?: Logger;
  /** Fresh instances that may fail in a row. Default FRESH_INSTANCES_TO_BLOCK. */
  freshLimit?: number;
}

/**
 * Did the stream come from an app instance that failed a check? A lead triggered by an input of such a stream is no
 * lead: one that reaches control after the instance failed is closed as it is stored.
 */
export function leadDiscarded(db: Db, stream: string): boolean {
  return one(db, 'SELECT 1 FROM discarded_streams WHERE stream = ?', stream) !== undefined;
}

/** The statuses a lead of a discarded stream is closed from: every one but a closed lead and one a person set aside. */
const DISCARDABLE = ['open', 'checking', 'reproduced', 'not_reproduced', 'flaky'] as const;

const isUnhealthy = (c: AppHealth): boolean => c.result.known && c.result.value === 'unhealthy';

export class InstanceHealth {
  constructor(private readonly d: InstanceHealthDeps) {}

  /** Called when an instance fails a check (the Health page's app row, health/service.ts). */
  onFailure?: (job: Job, failure: InstanceFailure) => void;

  /** Control's wiring hook (checker/host.ts): the agents' `app.health` frames come here once they are stored. */
  register(host: Pick<CheckerHost, 'checkers'>): void {
    agentFrames(host).on('appHealth', (job, health) => this.agentCheck(this.d.store.job(job.job_id), health));
  }

  private now(): string {
    return this.d.clock.now().toISOString();
  }

  private limit(): number {
    return this.d.freshLimit ?? FRESH_INSTANCES_TO_BLOCK;
  }

  // ------------------------------------------------------------------------------------------------ what is known

  /** The checks of the instance that say unhealthy, newest first. Empty for a healthy or unchecked instance. */
  failed(key: string): AppHealth[] {
    return this.d.store.appHealth.of(key).filter(isUnhealthy);
  }

  /** Is the instance a job would get unhealthy as far as anybody checked? */
  unhealthy(projectId: string, instanceId: string): boolean {
    return this.failed(appHealthKey({ id: '', project_id: projectId, app_instance: { id: instanceId } })).length > 0;
  }

  /** Every configured instance with a check that says unhealthy. */
  list(): UnhealthyInstance[] {
    const out: UnhealthyInstance[] = [];
    for (const p of this.d.store.projects())
      for (const i of p.target.app_mode === 'inside_agent' ? [] : appInstances(p.target)) {
        const key = appHealthKey({ id: '', project_id: p.id, app_instance: { id: i.id } });
        const last = one<Pick<FailureRow, 'detail'>>(
          this.d.db,
          'SELECT detail FROM app_health_failures WHERE app_instance = ? AND accepted = 0 ORDER BY at DESC, n DESC LIMIT 1',
          key,
        );
        for (const check of this.failed(key))
          out.push({ project_id: p.id, instance_id: i.id, url: i.url, check, detail: last?.detail ?? null });
      }
    return out;
  }

  /** Was the stream made on an instance that failed a check? Nothing of such a stream becomes a lead. */
  discarded(stream: string): boolean {
    return leadDiscarded(this.d.db, stream);
  }

  /** The times the job was taken off an instance that failed a check, oldest first. */
  failuresOf(jobId: string): { n: number; check: Check; detail: string; app_instance: string; accepted: boolean }[] {
    return this.rows(jobId).map((r) => ({
      n: r.n,
      check: checkOf(r.check_kind),
      detail: r.detail,
      app_instance: r.app_instance,
      accepted: r.accepted === 1,
    }));
  }

  private rows(jobId: string): FailureRow[] {
    return all<FailureRow>(this.d.db, 'SELECT * FROM app_health_failures WHERE job_id = ? ORDER BY n', jobId);
  }

  // ------------------------------------------------------------------------------------------------------- sources

  /**
   * The hosts' reach of the apps they watch. A host names an app by its URL; the check is kept for every instance
   * with that URL. An app inside the agent has no instance of its own: its checks are the job's.
   */
  hostReport(results: readonly AppHealthResult[]): void {
    if (!results.length) return;
    const at = this.now();
    for (const p of this.d.store.projects()) {
      if (p.target.app_mode === 'inside_agent') continue;
      for (const i of appInstances(p.target)) {
        const key = appKey(p.target.app_mode, i.url);
        for (const r of results.filter((x) => x.key === key))
          this.d.store.appHealth.put(
            {
              app_instance: AppInstanceId.parse(appHealthKey({ id: '', project_id: p.id, app_instance: { id: i.id } })),
              check: 'reachable',
              result: known(r.status === 'ok' ? 'healthy' : 'unhealthy', 1, HOST_REACH_SOURCE),
              at: r.checked_at,
              reporter: 'host',
            },
            at,
          );
      }
    }
  }

  /**
   * The agent's own check of the app its job runs on, as the `app.health` frame brings it (stored already, by
   * ws/records.ts). One that says unhealthy is a failure of the instance the job is on: it is kept open here, and
   * acted on when the agent ends the job (`ended`). The agent ends such a job right after the check, blocked; the
   * failure is what decides, not how the agent ended it. A check that could not say (an unknown result) is no failure.
   */
  agentCheck(job: Job, health: AppHealth): void {
    // A check of a job that ended already decides nothing more: the next job on the instance makes its own.
    if (health.reporter !== 'agent' || !isUnhealthy(health) || isTerminalJobStatus(job.status)) return;
    const key = appHealthKey(job);
    // The reach failed and then the start screen too, or the same check said so twice: one failure per instance.
    const open = this.rows(job.id).some((r) => r.app_instance === key && r.accepted === 0 && r.closed_at === null);
    if (open) return;
    this.insert(job, { key, check: health.check, detail: AGENT_CHECK_FAILED[health.check], stream: null, frame: null, accepted: false });
  }

  /**
   * The engine's answers about the screens the streams of running jobs start on. A start screen the project does
   * not know makes the instance unhealthy. Returns the jobs to stop for it: a stopped job's end (`ended`) sends it to
   * a fresh instance.
   */
  review(): JobToStop[] {
    const stop: JobToStop[] = [];
    const jobs = all<{ job_id: string }>(
      this.d.db,
      `SELECT DISTINCT s.job_id FROM record_streams s JOIN jobs j ON j.id = s.job_id
        WHERE s.start_screen_json IS NOT NULL AND j.status IN ${ACTIVE_SQL}
          AND NOT EXISTS (SELECT 1 FROM app_health_failures f WHERE f.stream = s.stream)`,
    );
    for (const { job_id } of jobs) {
      const job = this.d.store.job(job_id);
      const open = this.judgeStreams(job);
      if (open)
        stop.push({ jobId: job.id, reason: `the app instance failed its ${CHECK_WORDS[checkOf(open.check_kind)]} check: ${open.detail}` });
    }
    return stop;
  }

  // ------------------------------------------------------------------------------------------------------ decisions

  /**
   * A job's agent said how the job ended. Null: the job ends that way. Otherwise the job's instance failed a check
   * (the agent's own, `agentCheck`, or the engine's answer about a start screen), and what the job sent from it is
   * discarded: the job starts again on a fresh instance, or ends blocked once enough fresh instances failed in a row.
   * How the agent ended the job does not come into it.
   */
  ended(job: Job, status: TerminalJobStatus): AppHealthDecision | null {
    return this.d.db.transaction((): AppHealthDecision | null => {
      // A stop is nobody's start check: only a failure found before it (review) is acted on.
      if (status !== 'cancelled') this.judgeStreams(job);
      // Every failure nobody acted on yet is acted on now: a job that moved may have one for each instance it was on.
      const opens = this.rows(job.id).filter((r) => r.accepted === 0 && r.closed_at === null);
      // The job is taken off for the failure of the instance it is on, when that is one of them.
      const open = opens.find((r) => r.app_instance === appHealthKey(job)) ?? opens[0];
      if (!open) return null;
      const at = this.now();
      for (const r of opens) {
        this.d.db.prepare('UPDATE app_health_failures SET closed_at = ? WHERE job_id = ? AND n = ?').run(at, job.id, r.n);
        this.discard(job, r.app_instance, at);
      }
      // A run being stopped starts nothing again.
      if (job.run_id && this.d.store.run(job.run_id).status === 'stopping') return null;
      const words = CHECK_WORDS[checkOf(open.check_kind)];
      const failures = this.rows(job.id).filter((r) => r.accepted === 0).length;
      // The instance that failed, which is not the job's own when the answer is about a try before it moved.
      const named = /^instance:.*:([^:]+)$/.exec(open.app_instance)?.[1];
      const instance = named ? `app instance ${named}` : 'the app';
      if (failures - 1 < this.limit() && !this.runBlocked(job)) {
        this.d.log?.('warn', 'an app instance failed a check: its job starts again on a fresh instance', {
          job_id: job.id,
          app_instance: open.app_instance,
          check: open.check_kind,
        });
        return { type: 'again', why: `${instance} failed its ${words} check (${open.detail}); starting again on a fresh instance` };
      }
      const summary = `the app failed its ${words} check on ${this.limit()} fresh instances in a row: ${open.detail}`;
      const refusal: InfraError = {
        service: 'app',
        kind: 'network',
        http_status: null,
        provider_message: open.detail.slice(0, 500),
        endpoint: job.app_instance?.url ?? null,
        retry_at: null,
        at,
      };
      return { type: 'blocked', summary, infra: refusal };
    })();
  }

  /** Did a job of the same run already end blocked for the app? Then its other jobs are not started again either. */
  private runBlocked(job: Job): boolean {
    if (!job.run_id) return false;
    const worst = one<{ n: number }>(
      this.d.db,
      `SELECT COUNT(*) AS n FROM app_health_failures WHERE run_id = ? AND job_id != ? AND accepted = 0
        GROUP BY job_id ORDER BY n DESC LIMIT 1`,
      job.run_id,
      job.id,
    );
    return (worst?.n ?? 0) > this.limit();
  }

  /**
   * Reads the engine's answers about the job's streams that nobody acted on yet. Returns the failure it found, if
   * one. The same unknown start screen as on the instance before is no failure: the instance is healthy.
   */
  private judgeStreams(job: Job): FailureRow | null {
    let found: FailureRow | null = null;
    for (const s of this.d.store.records.streamsOfJob(job.id)) {
      const answer = s.start_screen;
      if (!answer?.known || answer.value !== 'unrecognised') continue;
      if (one(this.d.db, 'SELECT 1 FROM app_health_failures WHERE stream = ?', s.stream)) continue;
      // The answer is about the instance the stream was made on, which is not the job's own once the job moved.
      const key = streamInstance(this.d.store, job, s.stream).key;
      const frame = this.startFrame(s.stream);
      const before = this.rows(job.id).at(-1);
      const same = frame !== null && before?.check_kind === 'start_screen' && before.accepted === 0 && before.start_frame === frame;
      const at = this.now();
      this.d.store.appHealth.put(
        {
          app_instance: AppInstanceId.parse(key),
          check: 'start_screen',
          result: known(same ? 'healthy' : 'unhealthy', answer.confidence, START_SCREEN_SOURCE),
          at,
          reporter: 'agent',
        },
        at,
      );
      const detail = same
        ? 'the same start screen as on the instance before: the app changed, not the instance'
        : 'the start screen is not one the project knows';
      const row = this.insert(job, { key, check: 'start_screen', detail, stream: s.stream, frame, accepted: same });
      if (!same) found = row;
    }
    return found;
  }

  /** The frame a stream starts on: what its first input saw before it. Null for a stream without an input. */
  private startFrame(stream: string): string | null {
    for (let from = 0; ; from += 100) {
      const page = this.d.store.records.records(stream, { from, limit: 100 });
      for (const r of page) if (r.record.type === 'input') return r.record.input.frames.before;
      if (page.length < 100) return null;
    }
  }

  private insert(
    job: Job,
    f: { key: string; check: Check; detail: string; stream: string | null; frame: string | null; accepted: boolean },
  ): FailureRow {
    const n = (one<{ n: number }>(this.d.db, 'SELECT MAX(n) AS n FROM app_health_failures WHERE job_id = ?', job.id)?.n ?? 0) + 1;
    const at = this.now();
    this.d.db
      .prepare(
        `INSERT INTO app_health_failures (job_id, n, project_id, run_id, app_instance, check_kind, detail, stream, start_frame, accepted, at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        job.id,
        n,
        job.project_id,
        job.run_id,
        f.key,
        f.check,
        f.detail.slice(0, 500),
        f.stream,
        f.frame,
        f.accepted ? 1 : 0,
        at,
        f.accepted ? at : null,
      );
    const row = one<FailureRow>(this.d.db, 'SELECT * FROM app_health_failures WHERE job_id = ? AND n = ?', job.id, n);
    if (!row) throw new Error('the failure was not stored');
    this.onFailure?.(job, { check: f.check, detail: f.detail, at });
    return row;
  }

  /**
   * What the job sent from the instance that failed (`failed`, where its checks are kept) is thrown away: those
   * streams give no leads, and their leads close. A stream the job made on another instance, in a try before this
   * one, is kept: nothing says that instance was unhealthy. A lead may have come before the check that failed, so it
   * closes whatever became of it since: being checked, or with a verdict (the verdict stays on its check). Its open
   * check stops here, in the same transaction, and a replay job no agent has taken is cancelled before the queue is
   * looked at again; a replay an agent is running ends on its own, and nothing is asked about it any more.
   */
  private discard(job: Job, failed: string, at: string): void {
    const { leads, records } = this.d.store;
    const put = this.d.db.prepare('INSERT OR IGNORE INTO discarded_streams (stream, job_id, at) VALUES (?, ?, ?)');
    for (const s of records.streamsOfJob(job.id))
      if (streamInstance(this.d.store, job, s.stream).key === failed) put.run(s.stream, job.id, at);
    for (const lead of leads.list(job.project_id, DISCARDABLE)) {
      if (lead.job_id !== job.id) continue;
      // A lead whose input control does not hold cannot be told from the leads of the failed instance.
      const from = records.byId('input', lead.lead.trigger.input_id)?.stream ?? null;
      if (from !== null && !leadDiscarded(this.d.db, from)) continue;
      leads.setStatus(job.project_id, lead.lead_id, 'closed', DISCARDED_LEAD_REASON, at);
      for (const check of leads.checksOf(job.project_id, lead.lead_id)) {
        if (check.state !== 'requested' && check.state !== 'running') continue;
        leads.stopCheck(check.id, at);
        for (const plan of leads.plansOf(check.id)) {
          if (!plan.job_id || plan.job_end) continue;
          const replay = this.d.store.job(plan.job_id);
          if (replay.status !== 'queued') continue;
          this.d.store.putJob({
            ...replay,
            status: 'cancelled',
            ended_at: at,
            outcome_summary: `the lead is closed (${DISCARDED_LEAD_REASON}): it is not checked`,
          });
          leads.endPlanJob(replay.id, at);
        }
      }
    }
  }
}
