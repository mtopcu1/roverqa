// The map of an engine run: the snapshot the checker sends, kept as sent (engine/map.ts reads it).
import type { Known, Logger, MapSnapshotV2, Unknown } from '@roverqa/shared';
import { engineUnknown } from '../checker/engine.js';
import type { MapSnapshotStore } from '../store/map-snapshot.js';
import type { Clock } from '../util/clock.js';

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
