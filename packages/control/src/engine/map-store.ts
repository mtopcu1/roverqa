// The engine's map as control keeps it (engine/map.ts reads it). Control's map reads are synchronous, so they never
// call the engine: they read the last map the engine sent (GET /map/snapshot), kept in memory and in
// engine_map_state (migration 0036) so a restart serves it before the engine answers again.
//
// - engine_screens mirrors the snapshot's screens, so steering's SQL joins them like control's own `screens`.
// - engine_screen_ids records the engine screen of every observation control sent it: the bridge from control's own
//   screen ids (screen_members) to the engine's, and the membership steering reads.
// - The backfill sends observations stored before the switch, oldest first, so every old id resolves.
import { type EngineMapState, errorMessage, type Logger, type Screen } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, observationFromRow, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import type { EngineClient } from './client.js';

/** Observations the backfill sends per pass. */
export const BACKFILL_BATCH = 50;
/** Every n-th sync also refreshes projects nothing marked stale (a map the engine changed on its own). */
const FULL_SYNC_EVERY = 12;

type MapClient = Pick<EngineClient, 'enabled' | 'mapSnapshot' | 'identify'>;

export class EngineMapStore {
  private readonly states = new Map<string, EngineMapState>();
  /** Screen id -> its project, over every project read. */
  private readonly projectOf = new Map<string, string>();
  private readonly stale = new Set<string>();
  private readonly fetching = new Map<string, Promise<EngineMapState>>();
  private epoch = 0;
  private syncs = 0;
  private backfilling: Promise<number> | null = null;

  constructor(
    private readonly db: Db,
    private readonly engine: MapClient,
    private readonly clock: Clock,
    private readonly log: Logger = () => {},
  ) {}

  /** The project's map as last read: from memory, else from engine_map_state; null before the first read. */
  state(projectId: string): EngineMapState | null {
    const hit = this.states.get(projectId);
    if (hit) return hit;
    const r = one<Pick<RowOf<'engine_map_state'>, 'state_json'>>(
      this.db,
      'SELECT state_json FROM engine_map_state WHERE project_id = ?',
      projectId,
    );
    if (!r) {
      // Not read yet: read it in the background; this answer is an empty map.
      this.stale.add(projectId);
      return null;
    }
    const s = JSON.parse(r.state_json) as EngineMapState;
    this.remember(s);
    return s;
  }

  screens(projectId: string): Screen[] {
    return this.state(projectId)?.screens ?? [];
  }

  /** A screen of any project read, with its project's map. */
  screen(id: string): { screen: Screen; state: EngineMapState } | null {
    let projectId = this.projectOf.get(id);
    if (!projectId) {
      projectId = one<{ project_id: string }>(this.db, 'SELECT project_id FROM engine_screens WHERE id = ?', id)?.project_id;
      if (projectId) this.state(projectId);
    }
    const state = projectId ? this.states.get(projectId) : undefined;
    const screen = state?.screens.find((s) => s.id === id);
    return screen && state ? { screen, state } : null;
  }

  /** Moves when a screen id disappears from a map: cached memberships start over. */
  membershipEpoch(): number {
    return this.epoch;
  }

  /** Read the project's map again on the next sync (after an identify, a step, a broken edge). */
  markStale(projectId: string): void {
    this.stale.add(projectId);
  }

  /** Read the project's map now. Concurrent reads of one project share the call. */
  refresh(projectId: string): Promise<EngineMapState> {
    let p = this.fetching.get(projectId);
    if (!p) {
      this.stale.delete(projectId);
      p = this.engine
        .mapSnapshot(projectId)
        .then((s) => {
          this.save(s);
          return s;
        })
        .catch((e: unknown) => {
          this.stale.add(projectId);
          throw e;
        })
        .finally(() => this.fetching.delete(projectId));
      this.fetching.set(projectId, p);
    }
    return p;
  }

  /**
   * The periodic task: reads the maps marked stale (every FULL_SYNC_EVERY-th time, every project's), then sends a
   * batch of observations the engine hasn't seen. Errors are logged, never thrown: the next pass tries again.
   */
  async sync(): Promise<void> {
    if (!this.engine.enabled) return;
    const full = this.syncs++ % FULL_SYNC_EVERY === 0;
    const ids = full ? all<{ id: string }>(this.db, 'SELECT id FROM projects ORDER BY id').map((r) => r.id) : [...this.stale];
    for (const id of ids) {
      try {
        await this.refresh(id);
      } catch (e) {
        this.log('warn', 'engine map: snapshot read failed', { project_id: id, error: errorMessage(e) });
        return;
      }
    }
    await this.backfill().catch((e: unknown) => this.log('warn', 'engine map: backfill failed', { error: errorMessage(e) }));
  }

  /** Record which engine screen an observation is on (the engine's identify answer). Idempotent. */
  recordScreen(observationId: string, projectId: string, screenId: string): void {
    this.db
      .prepare(
        `INSERT INTO engine_screen_ids (observation_id, project_id, screen_id, recorded_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (observation_id) DO UPDATE SET screen_id = excluded.screen_id`,
      )
      .run(observationId, projectId, screenId, this.clock.now().toISOString());
  }

  /** The engine screen an observation is on; null when the engine hasn't identified it. */
  screenOfObservation(observationId: string): string | null {
    return (
      one<{ screen_id: string }>(this.db, 'SELECT screen_id FROM engine_screen_ids WHERE observation_id = ?', observationId)?.screen_id ??
      null
    );
  }

  /**
   * Today's engine id of a screen id from any time: an engine id the map has is itself; control's own id (from
   * before the switch, or a rebuild) is the engine screen most of its observations are on. Null when unknown.
   */
  resolve(id: string | null | undefined, ownResolve: (id: string) => string | null): string | null {
    if (!id) return null;
    if (this.screen(id)) return id;
    const own = ownResolve(id);
    if (!own) return null;
    const hit = one<{ screen_id: string }>(
      this.db,
      `SELECT e.screen_id FROM screen_members m JOIN engine_screen_ids e ON e.observation_id = m.observation_id
        WHERE m.screen_id = ? GROUP BY e.screen_id ORDER BY COUNT(*) DESC, e.screen_id LIMIT 1`,
      own,
    );
    return hit?.screen_id ?? null;
  }

  /** Observations the engine hasn't identified yet (stored before the switch, or while it was away). */
  pending(): number {
    return one<{ n: number }>(
      this.db,
      'SELECT COUNT(*) AS n FROM observations o WHERE NOT EXISTS (SELECT 1 FROM engine_screen_ids e WHERE e.observation_id = o.id)',
    )!.n;
  }

  /** Send the oldest observations the engine hasn't identified, BACKFILL_BATCH at a time. Returns how many were sent. */
  backfill(): Promise<number> {
    this.backfilling ??= this.doBackfill().finally(() => {
      this.backfilling = null;
    });
    return this.backfilling;
  }

  private async doBackfill(): Promise<number> {
    const rows = all<RowOf<'observations'>>(
      this.db,
      `SELECT o.rowid AS rowid, o.* FROM observations o
        WHERE NOT EXISTS (SELECT 1 FROM engine_screen_ids e WHERE e.observation_id = o.id) ORDER BY o.rowid LIMIT ?`,
      BACKFILL_BATCH,
    );
    for (const r of rows) {
      const res = await this.engine.identify({ observation: observationFromRow(r), predicted_screen_id: null });
      if (res.screen) this.recordScreen(r.id, r.project_id, res.screen.screen_id);
      this.markStale(r.project_id);
    }
    if (rows.length > 0) this.log('info', 'engine map: observations sent', { sent: rows.length, left: this.pending() });
    return rows.length;
  }

  private save(s: EngineMapState): void {
    const at = this.clock.now().toISOString();
    const ins = this.db.prepare(
      'INSERT INTO engine_screens (id, project_id, name, key_area, key_kind, key_overlay, seed_only) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO engine_map_state (project_id, map_version, state_json, fetched_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (project_id) DO UPDATE SET map_version = excluded.map_version, state_json = excluded.state_json,
             fetched_at = excluded.fetched_at`,
        )
        .run(s.project_id, s.map_version, JSON.stringify(s), at);
      this.db.prepare('DELETE FROM engine_screens WHERE project_id = ?').run(s.project_id);
      for (const x of s.screens)
        ins.run(x.id, s.project_id, x.name, x.identity_key.area, x.identity_key.kind, x.identity_key.overlay, x.seed_only ? 1 : 0);
    })();
    this.remember(s);
  }

  private remember(s: EngineMapState): void {
    const before = this.states.get(s.project_id);
    const now = new Set(s.screens.map((x) => x.id));
    if (before?.screens.some((x) => !now.has(x.id))) this.epoch++;
    for (const x of before?.screens ?? []) if (!now.has(x.id)) this.projectOf.delete(x.id);
    for (const id of now) this.projectOf.set(id, s.project_id);
    this.states.set(s.project_id, s);
  }
}
