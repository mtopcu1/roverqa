// The last map a checker sent for a project (map_snapshots), as sent. Control keeps it to answer reads while the
// checker is away; it builds nothing from it and changes nothing in it.
import type { MapSnapshotV2 } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { fromJson, json, one, type RowOf } from './rows.js';

export class MapSnapshotStore {
  constructor(private readonly db: Db) {}

  put(projectId: string, snapshot: MapSnapshotV2, at: string): void {
    this.db
      .prepare(
        `INSERT INTO map_snapshots (project_id, snapshot_json, fetched_at) VALUES (?, ?, ?)
         ON CONFLICT (project_id) DO UPDATE SET snapshot_json = excluded.snapshot_json, fetched_at = excluded.fetched_at`,
      )
      .run(projectId, json(snapshot), at);
  }

  /** The stored map and when it was fetched; null when the checker never sent one. */
  get(projectId: string): { snapshot: MapSnapshotV2; fetched_at: string } | null {
    const r = one<RowOf<'map_snapshots'>>(this.db, 'SELECT * FROM map_snapshots WHERE project_id = ?', projectId);
    return r ? { snapshot: fromJson<MapSnapshotV2>(r.snapshot_json), fetched_at: r.fetched_at } : null;
  }
}
