// The map of an engine run: the snapshot the checker sends, kept as sent (engine/map.ts reads it).
import type { Known, Logger, MapSnapshotV2, Unknown } from '@roverqa/shared';
import { engineUnknown } from '../checker/engine.js';
import type { MapSnapshotStore } from '../store/map-snapshot.js';
import type { Clock } from '../util/clock.js';

export type SnapshotEdge = MapSnapshotV2['edges'][number];

/** The states of a screen of the snapshot; none for a screen it does not list. */
export function statesOfScreen(map: MapSnapshotV2, screenId: string): Set<string> {
  return new Set(map.screens.find((s) => s.id === screenId)?.states.map((st) => st.id) ?? []);
}

/**
 * Every state that can be reached from any of `from` over the snapshot's own edges, with the edge it is reached by
 * on a way with the fewest edges (null for a state of `from`). `usable` leaves edges out. Nothing is added to the map
 * and no id is made: every edge is one the checker sent.
 */
export function reachedFrom(
  map: MapSnapshotV2,
  from: Iterable<string>,
  usable: (edge: SnapshotEdge) => boolean = () => true,
): Map<string, SnapshotEdge | null> {
  const out = new Map<string, SnapshotEdge[]>();
  for (const e of map.edges) {
    if (!usable(e)) continue;
    const list = out.get(e.from);
    if (list) list.push(e);
    else out.set(e.from, [e]);
  }
  const cameBy = new Map<string, SnapshotEdge | null>();
  const queue: string[] = [];
  for (const s of from) {
    if (cameBy.has(s)) continue;
    cameBy.set(s, null);
    queue.push(s);
  }
  for (let i = 0; i < queue.length; i++) {
    for (const e of out.get(queue[i] as string) ?? []) {
      if (cameBy.has(e.to)) continue;
      cameBy.set(e.to, e);
      queue.push(e.to);
    }
  }
  return cameBy;
}

/** The edges that lead to a reached state, in order; null for a state that was not reached. */
export function edgesTo(reached: ReadonlyMap<string, SnapshotEdge | null>, state: string): SnapshotEdge[] | null {
  if (!reached.has(state)) return null;
  const hops: SnapshotEdge[] = [];
  for (let e = reached.get(state); e; e = reached.get(e.from)) hops.unshift(e);
  return hops;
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
