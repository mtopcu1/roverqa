// Steering while the engine serves the map: the shortlist comes from the engine's steering feed (POST /map/steering),
// kept per project and read again in the background, never with a call per shortlist. Picks, claims, the brief and
// run metrics stay control's (steering/steering.ts over the engine's screens, engine/map.ts).
import { type EngineSteerItem, errorMessage, type Logger, type RpcParams, type RpcResult } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { notFound } from '../util/errors.js';
import { newId } from '../util/ids.js';
import type { EngineClient } from './client.js';

/** Items asked for per project: the feed is shared by every job of the project. */
export const STEERING_FEED_LIMIT = 200;
/** A feed older than this is read again on the next shortlist (in the background). */
export const STEERING_FEED_TTL_MS = 5_000;
/** Every n-th shortlist of a job offers a short free-exploration phase, as control's own steering does. */
const FREE_EVERY = 10;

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
   * `steer.shortlist`: the engine's next targets for this job, in the engine's order, without targets another job
   * holds; recorded in `shortlists` so `steer.pick` can refer to it. An empty feed offers free exploration.
   */
  shortlist(p: RpcParams<'steer.shortlist'>, resolve: (id: string) => string | null): RpcResult<'steer.shortlist'> {
    const job = one<Pick<RowOf<'jobs'>, 'id' | 'project_id'>>(this.db, 'SELECT id, project_id FROM jobs WHERE id = ?', p.job_id);
    if (!job) throw notFound('job', p.job_id);
    const now = this.clock.now().toISOString();
    const held = new Set(
      all<Pick<RowOf<'claims'>, 'screen_id' | 'element_key'>>(
        this.db,
        `SELECT screen_id, element_key FROM claims
          WHERE project_id = ? AND job_id != ? AND released_at IS NULL AND expires_at > ? AND screen_id IS NOT NULL`,
        job.project_id,
        job.id,
        now,
      ).map((c) => `${resolve(c.screen_id!) ?? c.screen_id}#${c.element_key ?? ''}`),
    );
    const heldScreens = new Set([...held].filter((k) => k.endsWith('#')).map((k) => k.slice(0, -1)));
    const targets = this.items(job.project_id)
      .map((i) => i.target)
      .filter((t) => !heldScreens.has(t.screen_id) && !held.has(t.target_id))
      .slice(0, p.limit);
    const n = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM shortlists WHERE job_id = ?', job.id)!.n;
    const id = newId('shortlist', this.clock.now().getTime());
    this.db
      .prepare(
        `INSERT INTO shortlists (id, project_id, job_id, screen_id, created_at, targets_json, brake_area, brake_share, random_share)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0)`,
      )
      .run(id, job.project_id, job.id, p.screen_id, now, json(targets));
    const free =
      targets.length === 0
        ? { offered: true, reason: 'No open exits left in memory: explore freely and report what you find.' }
        : n % FREE_EVERY === FREE_EVERY - 1
          ? { offered: true, reason: `Every ${FREE_EVERY}th pick: a short free-exploration phase is allowed.` }
          : { offered: false, reason: '' };
    return { shortlist_id: id, targets, brake: null, random_share: 0, free_exploration: free };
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
