// Screen-id mapping (migration 0033). A screen id is the hash of the observation it was created from; a merge,
// split or rebuild retires ids that raw tables still hold (steps, findings' repro paths, edge_breaks, shortlists,
// picks, claims). Every id ever issued is the hash of some observation, so `screen_id_aliases` (old id → observation)
// plus today's `screen_members` resolve any of them: `screen_id_map` is that join. Readers resolve on read; raw
// tables are never rewritten.
import type { Db } from '../db/migrate.js';
import { all, one } from '../store/rows.js';
import { hashId } from '../util/ids.js';

export class ScreenIds {
  constructor(private readonly db: Db) {}

  /**
   * Record the alias of every observation that has none yet (idempotent). The backfill for maps stored before 0033,
   * and for observations since: it runs on the first lookup that misses, so it costs nothing while ids are current.
   */
  sync(): number {
    const rows = all<{ id: string; project_id: string }>(
      this.db,
      `SELECT o.id, o.project_id FROM observations o
        WHERE NOT EXISTS (SELECT 1 FROM screen_id_aliases a WHERE a.via_observation_id = o.id)`,
    );
    if (rows.length === 0) return 0;
    const ins = this.db.prepare('INSERT OR IGNORE INTO screen_id_aliases (old_id, project_id, via_observation_id) VALUES (?, ?, ?)');
    this.db.transaction(() => {
      for (const r of rows) ins.run(hashId('screen', r.project_id, r.id), r.project_id, r.id);
    })();
    return rows.length;
  }

  /** Today's id of a screen id from any time: itself while current, its successor once retired, null if unknown. */
  resolve(id: string | null | undefined): string | null {
    if (!id) return null;
    if (one(this.db, 'SELECT 1 FROM screens WHERE id = ?', id)) return id;
    const lookup = () => one<{ new_id: string }>(this.db, 'SELECT new_id FROM screen_id_map WHERE old_id = ?', id)?.new_id ?? null;
    return lookup() ?? (this.sync() > 0 ? lookup() : null);
  }

  /** A steering target id (`<screen id>#<element key>`) with its screen resolved. */
  resolveTarget(targetId: string, screenId: string): string {
    const now = this.resolve(screenId);
    return now && now !== screenId && targetId.startsWith(`${screenId}#`) ? `${now}${targetId.slice(screenId.length)}` : targetId;
  }
}
