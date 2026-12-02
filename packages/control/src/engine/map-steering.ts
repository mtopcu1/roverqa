// Steering while the engine serves the map: the next target comes from the engine's steering feed (POST /map/steering),
// kept per project and read again in the background, never with a call per assignment. Assignments, claims, the brief
// and run metrics stay control's (steering/steering.ts over the engine's screens, engine/map.ts).
import { type EngineSteerItem, errorMessage, type Job, type Logger } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { seededRng } from '../steering/frontier.js';
import type { NextCandidate } from '../steering/steering.js';
import { all, one } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import type { EngineClient } from './client.js';

/** Items asked for per project: the feed is shared by every job of the project. */
export const STEERING_FEED_LIMIT = 200;
/** A feed older than this is read again on the next assignment (in the background). */
export const STEERING_FEED_TTL_MS = 5_000;

type Feed = { items: EngineSteerItem[]; at: number };

export class EngineSteeringFeed {
  private readonly feeds = new Map<string, Feed>();
  private readonly fetching = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly engine: Pick<EngineClient, 'steering'>,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
  ) {}

  /** The project's feed as last read ([] before the first read); a stale one is read again in the background. */
  items(projectId: string): EngineSteerItem[] {
    const f = this.feeds.get(projectId);
    if (!f || this.clock.now().getTime() - f.at >= STEERING_FEED_TTL_MS) void this.refresh(projectId).catch(() => {});
    return f?.items ?? [];
  }

  /** Read the project's feed now. Concurrent reads share the call; a failure keeps the last feed. */
  refresh(projectId: string): Promise<void> {
    let p = this.fetching.get(projectId);
    if (!p) {
      p = this.engine
        .steering({ project_id: projectId, limit: STEERING_FEED_LIMIT })
        .then((r) => {
          this.feeds.set(projectId, { items: r.items, at: this.clock.now().getTime() });
        })
        .catch((e: unknown) => {
          this.log('warn', 'engine steering: feed read failed', { project_id: projectId, error: errorMessage(e) });
          throw e;
        })
        .finally(() => this.fetching.delete(projectId));
      this.fetching.set(projectId, p);
    }
    return p;
  }

  /** Projects with a job running now: the periodic task keeps their feeds fresh. */
  async refreshActive(): Promise<void> {
    const ids = all<{ project_id: string }>(
      this.db,
      "SELECT DISTINCT project_id FROM jobs WHERE kind != 'repro' AND status IN ('assigned', 'starting', 'running', 'paused')",
    );
    for (const { project_id } of ids) await this.refresh(project_id).catch(() => {});
  }

  /**
   * The job's next target from the engine's heatmap (`steer.assign` / `steer.skip` record it). Each job works in a home
   * area: the area of its last assignment while the area still has heat, else (at the start, or when it cooled) the
   * hottest area no other running job works in, so the agents of one run spread out and move on to the next hottest
   * area. The target is the hottest of the home area, else of the current screen, else of the rest, never one another
   * job holds or this job already had. A discovery job's randomness is the chance that the target is drawn at random
   * from the other open targets instead (marked random). Nothing open: free exploration.
   */
  next(job: Job, screenId: string | null, had: ReadonlySet<string>, resolve: (id: string) => string | null): NextCandidate {
    const now = this.clock.now().toISOString();
    const claims = all<{ screen_id: string; element_key: string | null; area: string | null }>(
      this.db,
      `SELECT screen_id, element_key, area FROM claims
        WHERE project_id = ? AND job_id != ? AND released_at IS NULL AND expires_at > ? AND screen_id IS NOT NULL`,
      job.project_id,
      job.id,
      now,
    );
    const held = new Set(claims.map((c) => `${resolve(c.screen_id) ?? c.screen_id}#${c.element_key ?? ''}`));
    const heldScreens = new Set([...held].filter((k) => k.endsWith('#')).map((k) => k.slice(0, -1)));
    const open = this.items(job.project_id)
      .map((i) => i.target)
      .filter((t) => !heldScreens.has(t.screen_id) && !held.has(t.target_id) && !had.has(t.target_id));
    // Areas other running jobs work in: their target claims, and the area of their latest ranked assignment (agents
    // that start together have no claims yet).
    const homes = all<{ area: string | null }>(
      this.db,
      `SELECT p.area FROM picks p JOIN jobs j ON j.id = p.job_id
        WHERE p.project_id = ? AND p.job_id != ? AND p.kind = 'assigned' AND j.status IN ('assigned', 'starting', 'running', 'paused')
          AND p.created_at = (SELECT MAX(created_at) FROM picks WHERE job_id = p.job_id AND kind = 'assigned')`,
      job.project_id,
      job.id,
    );
    const others = new Set([...claims, ...homes].map((c) => c.area).filter((a): a is string => !!a));
    const home = this.homeArea(job.id, open, others);
    const tier = (t: (typeof open)[number]) => (t.area === home ? 0 : t.screen_id === screenId ? 1 : 2);
    const ranked = open
      .map((t, i) => ({ t, i }))
      .sort((a, b) => tier(a.t) - tier(b.t) || a.i - b.i)
      .map((x) => x.t);
    const randomness = job.mode?.kind === 'discovery' ? job.mode.randomness : 0;
    const rng = seededRng(`${job.id}:${had.size}`);
    const target =
      ranked.length > 1 && rng() < randomness
        ? { ...ranked[1 + Math.floor(rng() * (ranked.length - 1))]!, random: true }
        : (ranked[0] ?? null);
    return {
      target,
      brake_area: null,
      free_reason: target ? null : 'No open targets left in memory: explore freely and report what you find.',
    };
  }

  /**
   * The job's home area: the area of its last ranked assignment while that still has heat; else the hottest area
   * (summed heat) that no other running job works in; else the hottest. Null with no heat at all.
   */
  private homeArea(jobId: string, open: readonly { area: string; score: number }[], others: ReadonlySet<string>): string | null {
    const heat = new Map<string, number>();
    for (const t of open) heat.set(t.area, (heat.get(t.area) ?? 0) + t.score);
    const last = one<{ area: string | null }>(
      this.db,
      "SELECT area FROM picks WHERE job_id = ? AND kind = 'assigned' AND area IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      jobId,
    )?.area;
    if (last && heat.has(last)) return last;
    const hottest = [...heat].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return (hottest.find(([a]) => !others.has(a)) ?? hottest[0])?.[0] ?? null;
  }

  /** The brief's gaps: the feed's first targets, one line each with the engine's reason. */
  gaps(projectId: string, max = 10): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const i of this.items(projectId)) {
      if (seen.has(i.target.screen_id) || out.length >= max) continue;
      seen.add(i.target.screen_id);
      out.push(`${i.target.screen_name}: ${i.why}`);
    }
    return out;
  }
}
