// The engine's map of a project as pages read it: the snapshot as sent, nothing derived from it.
import type { ApiResponse, MapSnapshotV2, Unknown } from '@roverqa/shared';
import type { SnapshotMaps } from './map-store.js';

/**
 * The map of a project the engine checks, for a page: the snapshot as the engine sent it (screens with their states,
 * edges, where the app starts), when it was read, and why the engine does not answer now, if it does not.
 */
export interface EngineSnapshotView {
  project_id: string;
  /** Null before the engine sent a map. */
  snapshot: MapSnapshotV2 | null;
  fetched_at: string | null;
  /** Set while the engine cannot answer: the snapshot above is the last one it sent. */
  waiting: Unknown | null;
}

export function snapshotView(maps: SnapshotMaps, projectId: string): EngineSnapshotView {
  const hit = maps.get(projectId);
  return { project_id: projectId, snapshot: hit?.snapshot ?? null, fetched_at: hit?.fetched_at ?? null, waiting: maps.waiting(projectId) };
}

/**
 * `getMap` for a project the engine checks. That answer is in the shape of control's own map (identity keys,
 * derivations, replayable transitions), which a snapshot does not have, and control makes none up: the lists are
 * empty and `derived_by` says whose map it is. The map itself is `snapshotView`.
 */
export function snapshotAsOwnMap(
  maps: SnapshotMaps,
  projectId: string,
  activeClaims: ApiResponse<'getMap'>['active_claims'],
): ApiResponse<'getMap'> {
  return {
    project_id: projectId,
    map_version: maps.version(projectId),
    derivation: null,
    screens: [],
    transitions: [],
    flows: [],
    open_uncertain_pairs: 0,
    active_claims: activeClaims,
    derived_by: 'engine',
  };
}
