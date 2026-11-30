// Usage caps (spec §11): per run and per UTC day (agent-hours, Claude account % from limit samples, vision calls),
// plus the account caps (7-day pause, 5-hour no-new-job). evaluate() is a small state machine over the active caps:
//
//   ok ──cap reached──► tripped (event row, live `usage.cap`, action) ──value back under the cap──► cleared
//
// Actions: stop_run (that run: queued jobs cancelled, running jobs finish their step), pause_fleet (no new jobs,
// running jobs finish their step and stop; queued jobs wait), no_new_jobs (queued jobs wait). The fleet state is
// the strongest active action.
import type { Job, Logger, UsageCapState, UsageCapTrip } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { SettingsStore } from '../settings.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { ulid } from '../util/ids.js';
import { wired } from '../util/wired.js';

type Trip = UsageCapTrip;
type Want = Omit<Trip, 'id' | 'at' | 'cleared_at'>;
type CapName = Trip['cap'];

/** What caps need from the job queue. */
export interface CapActions {
  /** Stop one run because of a cap: queued jobs cancelled, active jobs get a graceful job.stop. */
  stopRunForCap(runId: string, reason: string): void;
  /** Gracefully stop every active job (queued jobs stay queued). */
  stopActiveForCap(reason: string): void;
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ACTIVE_RUN = "('queued', 'running', 'stopping')";
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

const UNIT: Record<CapName, (v: number) => string> = {
  run_max_agent_hours: (v) => `${round(v)} agent-hours`,
  day_max_agent_hours: (v) => `${round(v)} agent-hours`,
  run_max_claude_pct: (v) => `${round(v, 1)} points of the Claude 7-day limit`,
  day_max_claude_pct: (v) => `${round(v, 1)} points of the Claude 7-day limit`,
  run_max_vision_calls: (v) => `${v} vision calls`,
  day_max_vision_calls: (v) => `${v} vision calls`,
  pause_fleet_seven_day_pct: (v) => `Claude 7-day usage at ${v}%`,
  no_new_job_five_hour_pct: (v) => `Claude 5-hour usage at ${v}%`,
};

function fromRow(r: RowOf<'usage_cap_events'>): Trip {
  return {
    id: r.id,
    cap: r.cap as Trip['cap'],
    scope: r.scope as Trip['scope'],
    run_id: r.run_id ?? null,
    value: r.value,
    limit: r.limit_value,
    action: r.action as Trip['action'],
    reason: r.reason,
    at: r.at,
    cleared_at: r.cleared_at ?? null,
  };
}

export class UsageCapService {
  actions: CapActions | null = null;

  constructor(
    private db: Db,
    private clock: Clock,
    private settings: SettingsStore,
    private bus: EventBus,
    private log: Logger = () => {},
  ) {}

  // ------------------------------------------------------------------------------------------- measures

  /** Agent-hours of jobs overlapping [from, to). */
  private agentHours(jobs: Pick<RowOf<'jobs'>, 'started_at' | 'ended_at'>[], from: number, to: number): number {
    let ms = 0;
    for (const j of jobs) {
      if (!j.started_at) continue;
      const a = Math.max(Date.parse(j.started_at), from);
      const b = Math.min(j.ended_at ? Date.parse(j.ended_at) : to, to);
      if (b > a) ms += b - a;
    }
    return ms / HOUR;
  }

  /** Points of the 7-day percent consumed since `from`: positive steps between samples (drops are window resets). */
  private claudePct(from: number): number | null {
    const base = one<Pick<RowOf<'account_limit_samples'>, 'seven_day_pct'>>(
      this.db,
      'SELECT seven_day_pct FROM account_limit_samples WHERE at < ? AND seven_day_pct IS NOT NULL ORDER BY at DESC LIMIT 1',
      new Date(from).toISOString(),
    );
    const inWindow = all<Pick<RowOf<'account_limit_samples'>, 'seven_day_pct'>>(
      this.db,
      'SELECT seven_day_pct FROM account_limit_samples WHERE at >= ? AND seven_day_pct IS NOT NULL ORDER BY at',
      new Date(from).toISOString(),
    ).map((r) => r.seven_day_pct as number);
    const pts = base ? [base.seven_day_pct as number, ...inWindow] : inWindow;
    if (pts.length < 2) return pts.length === 0 ? null : 0;
    let sum = 0;
    for (let i = 1; i < pts.length; i++) if (pts[i]! > pts[i - 1]!) sum += pts[i]! - pts[i - 1]!;
    return round(sum, 2);
  }

  /**
   * Vision calls today and per active run, kept as running counters. Usage rows are append-only, so each pass reads
   * only the rows added since the last one (by rowid). A run's counter is counted once from SQL when the run is first
   * measured; the day counter is counted again from the (source, at) index when the UTC day changes.
   */
  private vision: { rowid: number; day: string; dayCalls: number; runs: Map<string, number> } | null = null;

  private visionCounts(dayIso: string, runIds: readonly string[]): { day: number; runs: Map<string, number> } {
    let v = this.vision;
    if (!v) {
      const top = one<{ r: number | null }>(this.db, 'SELECT MAX(rowid) AS r FROM usage_records')!.r ?? 0;
      v = this.vision = { rowid: top, day: '', dayCalls: 0, runs: new Map() };
    } else {
      for (const r of all<{ rowid: number; at: string; n: number; run_id: string | null }>(
        this.db,
        `SELECT u.rowid AS rowid, u.at, MAX(u.image_count, 1) AS n, j.run_id FROM usage_records u LEFT JOIN jobs j ON j.id = u.job_id
         WHERE u.rowid > ? AND +u.source = 'vision' ORDER BY u.rowid`,
        v.rowid,
      )) {
        if (r.at >= v.day) v.dayCalls += r.n;
        if (r.run_id && v.runs.has(r.run_id)) v.runs.set(r.run_id, v.runs.get(r.run_id)! + r.n);
      }
      // Brain and embedder rows advance the mark too.
      v.rowid = one<{ r: number | null }>(this.db, 'SELECT MAX(rowid) AS r FROM usage_records')!.r ?? v.rowid;
    }
    if (v.day !== dayIso) {
      v.day = dayIso;
      v.dayCalls = one<{ n: number }>(
        this.db,
        "SELECT COALESCE(SUM(MAX(image_count, 1)), 0) AS n FROM usage_records WHERE source = 'vision' AND at >= ? AND rowid <= ?",
        dayIso,
        v.rowid,
      )!.n;
    }
    const runs = new Map<string, number>();
    for (const id of runIds) {
      if (!v.runs.has(id))
        v.runs.set(
          id,
          one<{ n: number }>(
            this.db,
            `SELECT COALESCE(SUM(MAX(u.image_count, 1)), 0) AS n FROM jobs j JOIN usage_records u ON u.job_id = j.id
             WHERE j.run_id = ? AND u.source = 'vision' AND u.rowid <= ?`,
            id,
            v.rowid,
          )!.n,
        );
      runs.set(id, v.runs.get(id)!);
    }
    // Ended runs are not measured again.
    for (const id of v.runs.keys()) if (!runs.has(id)) v.runs.delete(id);
    return { day: v.dayCalls, runs };
  }

  private measure(): Omit<UsageCapState, 'state' | 'active'> {
    const now = this.clock.now().getTime();
    const dayStart = Math.floor(now / DAY) * DAY;
    const dayIso = new Date(dayStart).toISOString();
    const dayJobs = all<Pick<RowOf<'jobs'>, 'started_at' | 'ended_at'>>(
      this.db,
      'SELECT started_at, ended_at FROM jobs WHERE started_at IS NOT NULL AND (ended_at IS NULL OR ended_at > ?)',
      dayIso,
    );
    const active = all<Pick<RowOf<'runs'>, 'id' | 'started_at' | 'created_at'>>(
      this.db,
      `SELECT id, started_at, created_at FROM runs WHERE status IN ${ACTIVE_RUN} ORDER BY created_at, id`,
    );
    const vision = this.visionCounts(
      dayIso,
      active.map((r) => r.id as string),
    );
    const runs = active.map((r) => {
      const jobs = all<Pick<RowOf<'jobs'>, 'started_at' | 'ended_at'>>(
        this.db,
        'SELECT started_at, ended_at FROM jobs WHERE run_id = ?',
        r.id,
      );
      const since = Date.parse(r.started_at ?? r.created_at);
      return {
        run_id: r.id as string,
        agent_hours: round(this.agentHours(jobs, 0, now), 3),
        vision_calls: vision.runs.get(r.id)!,
        claude_pct: this.claudePct(since),
      };
    });
    const last = one<RowOf<'account_limit_samples'>>(this.db, 'SELECT * FROM account_limit_samples ORDER BY at DESC LIMIT 1');
    return {
      day: {
        start: dayIso,
        agent_hours: round(this.agentHours(dayJobs, dayStart, now), 3),
        vision_calls: vision.day,
        claude_pct: this.claudePct(dayStart),
      },
      account: {
        five_hour_pct: last?.five_hour_pct ?? null,
        seven_day_pct: last?.seven_day_pct ?? null,
        sampled_at: last?.at ?? null,
      },
      runs,
      evaluated_at: new Date(now).toISOString(),
    };
  }

  /** Caps that are reached right now. */
  private wanted(m: Omit<UsageCapState, 'state' | 'active'>): Want[] {
    const c = this.settings.get().usage_caps;
    const out: Want[] = [];
    const add = (
      cap: CapName,
      scope: Trip['scope'],
      runId: string | null,
      value: number | null,
      limit: number | null,
      action: Trip['action'],
    ) => {
      if (value === null || limit === null || value < limit) return;
      const who = scope === 'run' ? `run ${runId} used` : scope === 'day' ? 'today the fleet used' : '';
      const reason = scope === 'account' ? `${UNIT[cap](value)} (cap ${limit}%)` : `${who} ${UNIT[cap](value)} (cap ${limit})`;
      out.push({ cap, scope, run_id: runId, value, limit, action, reason });
    };
    for (const r of m.runs) {
      add('run_max_agent_hours', 'run', r.run_id, r.agent_hours, c.run_max_agent_hours, 'stop_run');
      add('run_max_claude_pct', 'run', r.run_id, r.claude_pct, c.run_max_claude_pct, 'stop_run');
      add('run_max_vision_calls', 'run', r.run_id, r.vision_calls, c.run_max_vision_calls, 'stop_run');
    }
    add('day_max_agent_hours', 'day', null, m.day.agent_hours, c.day_max_agent_hours, 'pause_fleet');
    add('day_max_claude_pct', 'day', null, m.day.claude_pct, c.day_max_claude_pct, 'pause_fleet');
    add('day_max_vision_calls', 'day', null, m.day.vision_calls, c.day_max_vision_calls, 'pause_fleet');
    add('pause_fleet_seven_day_pct', 'account', null, m.account.seven_day_pct, c.pause_fleet_seven_day_pct, 'pause_fleet');
    add('no_new_job_five_hour_pct', 'account', null, m.account.five_hour_pct, c.no_new_job_five_hour_pct, 'no_new_jobs');
    return out;
  }

  /** Active caps, read once and kept until evaluate() changes them (only this service writes usage_cap_events). */
  private active: Trip[] | null = null;

  private activeRows(): Trip[] {
    this.active ??= all<RowOf<'usage_cap_events'>>(this.db, 'SELECT * FROM usage_cap_events WHERE cleared_at IS NULL ORDER BY at, id').map(
      fromRow,
    );
    return this.active;
  }

  private static stateOf(active: Trip[]): UsageCapState['state'] {
    if (active.some((t) => t.action === 'pause_fleet')) return 'paused';
    if (active.some((t) => t.action === 'no_new_jobs')) return 'no_new_jobs';
    return 'ok';
  }

  // ------------------------------------------------------------------------------------------- state machine

  /** Compare reached caps with the active ones: trip new ones (record + act + emit), clear the rest. */
  evaluate(): UsageCapState {
    const m = this.measure();
    const want = this.wanted(m);
    const key = (t: Pick<Trip, 'cap' | 'run_id'>) => `${t.cap}|${t.run_id ?? ''}`;
    const wantKeys = new Set(want.map(key));
    const now = m.evaluated_at;
    const active = this.activeRows();
    const activeKeys = new Set(active.map(key));
    const changes: Trip[] = [];

    for (const t of active) {
      if (wantKeys.has(key(t))) continue;
      this.db.prepare('UPDATE usage_cap_events SET cleared_at = ? WHERE id = ?').run(now, t.id);
      changes.push({ ...t, cleared_at: now });
      this.active = null;
    }
    const tripped: Trip[] = [];
    for (const w of want) {
      if (activeKeys.has(key(w))) continue;
      const t: Trip = { ...w, id: `cap_${ulid(Date.parse(now))}`, at: now, cleared_at: null };
      this.db
        .prepare(
          'INSERT INTO usage_cap_events (id, cap, scope, run_id, value, limit_value, action, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(t.id, t.cap, t.scope, t.run_id, t.value, t.limit, t.action, t.reason, t.at);
      tripped.push(t);
      changes.push(t);
      this.active = null;
    }

    const state = UsageCapService.stateOf(this.activeRows());
    for (const t of changes) {
      this.bus.publish(null, { type: 'usage.cap', trip: t, state });
      if (t.cleared_at) this.log('info', `usage cap cleared: ${t.cap}`);
      else this.log('warn', `usage cap reached: ${t.reason} → ${t.action}`, { cap: t.cap, action: t.action });
    }
    // Act after recording, so the pass that acting asks for sees the cap as active and doesn't act twice.
    for (const t of tripped) {
      if (t.action === 'stop_run' && t.run_id) wired(this.actions, 'caps.actions').stopRunForCap(t.run_id, `usage cap: ${t.reason}`);
      if (t.action === 'pause_fleet') wired(this.actions, 'caps.actions').stopActiveForCap(`usage cap: ${t.reason}`);
    }
    return { ...m, state, active: this.activeRows() };
  }

  /**
   * New usage records were stored. They move only the vision-call caps, so evaluate only when one of those is now
   * reached and not yet active; everything else waits for the next tick. Reading the counters costs the new rows only.
   */
  onUsage(): void {
    const c = this.settings.get().usage_caps;
    if (c.run_max_vision_calls === null && c.day_max_vision_calls === null) return;
    const now = this.clock.now().getTime();
    const dayIso = new Date(Math.floor(now / DAY) * DAY).toISOString();
    const runIds = all<Pick<RowOf<'runs'>, 'id'>>(this.db, `SELECT id FROM runs WHERE status IN ${ACTIVE_RUN}`).map((r) => r.id as string);
    const v = this.visionCounts(dayIso, runIds);
    const active = new Set(this.activeRows().map((t) => `${t.cap}|${t.run_id ?? ''}`));
    const reached =
      (c.day_max_vision_calls !== null && v.day >= c.day_max_vision_calls && !active.has('day_max_vision_calls|')) ||
      (c.run_max_vision_calls !== null &&
        [...v.runs].some(([id, n]) => n >= c.run_max_vision_calls! && !active.has(`run_max_vision_calls|${id}`)));
    if (reached) this.evaluate();
  }

  /** Current state without acting (GET /usage/caps). */
  state(): UsageCapState {
    const m = this.measure();
    const active = this.activeRows();
    return { ...m, state: UsageCapService.stateOf(active), active };
  }

  /** Queue gate: no new job while the fleet is paused or capped, or while the job's run hit a run cap. */
  canDispatch(job: Pick<Job, 'run_id'>): boolean {
    const active = this.activeRows();
    if (UsageCapService.stateOf(active) !== 'ok') return false;
    return !job.run_id || !active.some((t) => t.scope === 'run' && t.run_id === job.run_id);
  }

  /** Recorded caps, newest first. */
  events(limit: number, offset: number): { items: Trip[]; total: number } {
    const total = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM usage_cap_events')!.n;
    const items = all<RowOf<'usage_cap_events'>>(
      this.db,
      'SELECT * FROM usage_cap_events ORDER BY at DESC, id DESC LIMIT ? OFFSET ?',
      limit,
      offset,
    ).map(fromRow);
    return { items, total };
  }
}
