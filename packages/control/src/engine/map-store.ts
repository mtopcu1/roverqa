// The engine's map as control keeps it (engine/map.ts reads it). Control's map reads are synchronous, so they never
// call the engine: they read the last map the engine sent (GET /map/snapshot), kept in memory and in
// engine_map_state (migration 0036) so a restart serves it before the engine answers again.
//
// - engine_screens mirrors the snapshot's screens, so steering's SQL joins them like control's own `screens`.
// - engine_screen_ids records the engine screen of every observation control sent it: the bridge from control's own
//   screen ids (screen_members) to the engine's, and the membership steering reads.
// - The backfill sends observations stored before the switch, oldest first, so every old id resolves.
import { type EngineMapState, errorMessage, type Known, type Logger, type MapSnapshotV2, type Screen, type Unknown } from '@roverqa/shared';
import { engineUnknown } from '../checker/engine.js';
import type { Db } from '../db/migrate.js';
import type { MapSnapshotStore } from '../store/map-snapshot.js';
import { all, count, observationFromRow, one, type RowOf } from '../store/rows.js';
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
    return count(
      this.db,
      'SELECT COUNT(*) AS n FROM observations o WHERE NOT EXISTS (SELECT 1 FROM engine_screen_ids e WHERE e.observation_id = o.id)',
    );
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

// ---------------------------------------------------------------------------------------------------------------------
// The map of an engine run: the snapshot the checker sends, kept as sent.

type SnapshotEdge = MapSnapshotV2['edges'][number];

/** A way through the snapshot: the edges to follow, in order. `from_start`: it begins where the app starts. */
export interface SnapshotRoute {
  hops: SnapshotEdge[];
  from_start: boolean;
}

/** The fewest edges from any of `from` to any of `to`; null when the snapshot has no way. */
function fewestEdges(map: MapSnapshotV2, from: ReadonlySet<string>, to: ReadonlySet<string>): SnapshotEdge[] | null {
  const cameBy = new Map<string, SnapshotEdge | null>();
  const queue: string[] = [];
  for (const s of from) {
    cameBy.set(s, null);
    queue.push(s);
  }
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i];
    if (at === undefined) break;
    if (to.has(at)) {
      const hops: SnapshotEdge[] = [];
      for (let e = cameBy.get(at); e; e = cameBy.get(e.from)) hops.unshift(e);
      return hops;
    }
    for (const e of map.edges) {
      if (e.from !== at || cameBy.has(e.to)) continue;
      cameBy.set(e.to, e);
      queue.push(e.to);
    }
  }
  return null;
}

/**
 * The route to a screen over the snapshot's own edges: from the screen the agent is on when the snapshot has a way
 * from there, else from where the app starts. Null when the snapshot knows neither. Nothing is added to the map and
 * no id is made: every hop is an edge as the checker sent it.
 */
export function snapshotRoute(map: MapSnapshotV2, fromScreenId: string | null, toScreenId: string): SnapshotRoute | null {
  const statesOf = (screenId: string) => new Set(map.screens.find((s) => s.id === screenId)?.states.map((st) => st.id) ?? []);
  const to = statesOf(toScreenId);
  if (to.size === 0) return null;
  if (fromScreenId !== null) {
    const hops = fewestEdges(map, statesOf(fromScreenId), to);
    if (hops) return { hops, from_start: false };
  }
  if (!map.start.known) return null;
  const hops = fewestEdges(map, statesOf(map.start.value), to);
  return hops ? { hops, from_start: true } : null;
}

export interface SnapshotMapsDeps {
  /** The map of the engine checker, behind the seam (checker/seam.ts). It answers unknown; it does not throw. */
  ask: (projectId: string) => Promise<Known<MapSnapshotV2>>;
  store: Pick<MapSnapshotStore, 'put' | 'get'>;
  clock: Clock;
  log?: Logger;
}

/**
 * The snapshots of the projects the engine checks. Control reads a map synchronously, so a read never asks the
 * engine: it gets the snapshot as last sent (map_snapshots). While the engine cannot answer, that last snapshot
 * stays and `waiting` says why; an unknown answer never empties the map.
 */
export class SnapshotMaps {
  private readonly versions = new Map<string, number>();
  private readonly why = new Map<string, Unknown>();
  private readonly stale = new Set<string>();
  private readonly reading = new Map<string, Promise<Known<MapSnapshotV2>>>();
  /** Screen id -> project, over the snapshots read so far. */
  private readonly projectOf = new Map<string, string>();

  constructor(private readonly d: SnapshotMapsDeps) {}

  /** The snapshot as last sent, with when; null before the engine sent one. */
  get(projectId: string): { snapshot: MapSnapshotV2; fetched_at: string } | null {
    const hit = this.d.store.get(projectId);
    if (hit) this.remember(projectId, hit.snapshot);
    return hit;
  }

  /** Why the last question got no snapshot; null while the engine answers (or was not asked yet). */
  waiting(projectId: string): Unknown | null {
    return this.why.get(projectId) ?? null;
  }

  /** Moves each time the engine sends a snapshot that differs from the last one. */
  version(projectId: string): number {
    return this.versions.get(projectId) ?? 0;
  }

  /** The project whose snapshot lists this screen; null when none read so far does. */
  projectOfScreen(screenId: string): string | null {
    return this.projectOf.get(screenId) ?? null;
  }

  /** Ask again on the next round (a record of the project arrived). */
  markStale(projectId: string): void {
    this.stale.add(projectId);
  }

  /** Ask the engine now. Concurrent questions about one project share the call. */
  read(projectId: string): Promise<Known<MapSnapshotV2>> {
    let p = this.reading.get(projectId);
    if (!p) {
      this.stale.delete(projectId);
      p = this.d
        .ask(projectId)
        .catch((e: unknown): Known<MapSnapshotV2> => engineUnknown(e))
        .then((answer) => {
          this.take(projectId, answer);
          return answer;
        })
        .finally(() => this.reading.delete(projectId));
      this.reading.set(projectId, p);
    }
    return p;
  }

  /** One round: the projects given (those with a running engine run) and the ones marked stale. */
  async sync(projects: readonly string[]): Promise<void> {
    for (const id of new Set([...projects, ...this.stale])) await this.read(id);
  }

  private take(projectId: string, answer: Known<MapSnapshotV2>): void {
    const log = this.d.log ?? (() => {});
    if (!answer.known) {
      if (!this.why.has(projectId))
        log('warn', 'the engine did not send its map; the last one stays', { project_id: projectId, reason: answer.reason });
      this.why.set(projectId, answer);
      this.stale.add(projectId);
      return;
    }
    if (this.why.delete(projectId)) log('info', 'the engine sends its map again', { project_id: projectId });
    const before = this.d.store.get(projectId);
    if (!before || JSON.stringify(before.snapshot) !== JSON.stringify(answer.value))
      this.versions.set(projectId, this.version(projectId) + 1);
    this.d.store.put(projectId, answer.value, this.d.clock.now().toISOString());
    this.remember(projectId, answer.value);
  }

  private remember(projectId: string, map: MapSnapshotV2): void {
    for (const [screen, project] of this.projectOf) if (project === projectId) this.projectOf.delete(screen);
    for (const s of map.screens) this.projectOf.set(s.id, projectId);
  }
}
