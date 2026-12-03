// Point reads of the map for code outside it: findings (dedupe, issue text, repro analysis), the repro PDF, run
// reports and run metrics. The default MapProvider serves these from the map tables; callers never query them.
import type { IdentityKey, Screen, ScreenDescription, ScrollState } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, one, type RowOf, screenFromRow } from '../store/rows.js';

const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');

export class MapLookupsSql {
  constructor(private db: Db) {}

  /** The screens with these ids that exist (any project); unknown ids are left out. */
  screensById(ids: readonly string[]): Map<string, Screen> {
    const uniq = [...new Set(ids)];
    if (!uniq.length) return new Map();
    return new Map(
      all<RowOf<'screens'>>(this.db, `SELECT * FROM screens WHERE id IN (${marks(uniq.length)})`, ...uniq).map((r) => {
        const s = screenFromRow(r);
        return [s.id, s] as const;
      }),
    );
  }

  /** Ids of the project's screens with this identity key (no overlay matches no overlay only). */
  screensWithKey(projectId: string, key: IdentityKey): string[] {
    return all<{ id: string }>(
      this.db,
      "SELECT id FROM screens WHERE project_id = ? AND key_area = ? AND key_kind = ? AND IFNULL(key_overlay, '') = ? ORDER BY id",
      projectId,
      key.area,
      key.kind,
      key.overlay ?? '',
    ).map((r) => r.id);
  }

  /** Screens these sessions reached (`visited`), screens first seen in them (`discovered`), the project's flows they cover. */
  sessionCoverage(projectId: string, sessionIds: readonly string[]): { visited: number; discovered: number; flows: number } {
    if (!sessionIds.length) return { visited: 0, discovered: 0, flows: 0 };
    const inSessions = `(${marks(sessionIds.length)})`;
    const visited = one<{ n: number }>(
      this.db,
      `SELECT COUNT(DISTINCT m.screen_id) AS n FROM observations o JOIN screen_members m ON m.observation_id = o.id WHERE o.session_id IN ${inSessions}`,
      ...sessionIds,
    )!.n;
    const discovered = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM screens s JOIN observations o ON o.id = s.canonical_observation_id WHERE o.session_id IN ${inSessions}`,
      ...sessionIds,
    )!.n;
    const flows = one<{ n: number }>(
      this.db,
      `SELECT COUNT(*) AS n FROM flows f
        WHERE f.project_id = ? AND EXISTS (SELECT 1 FROM json_each(f.session_ids_json) s WHERE s.value IN ${inSessions})`,
      projectId,
      ...sessionIds,
    )!.n;
    return { visited, discovered, flows };
  }

  /** What an observation recorded: the screen description and its scroll state; null when it isn't stored. */
  observationScene(observationId: string): { description: ScreenDescription; scroll: ScrollState | null } | null {
    const r = one<Pick<RowOf<'observations'>, 'description_json' | 'scroll_json'>>(
      this.db,
      'SELECT description_json, scroll_json FROM observations WHERE id = ?',
      observationId,
    );
    return r ? { description: JSON.parse(r.description_json), scroll: r.scroll_json ? JSON.parse(r.scroll_json) : null } : null;
  }

  /** Perceptual hash of a stored screenshot, from any observation made of it (the agent computes them). */
  phashOf(sha256: string): string | null {
    return (
      one<{ phash: string }>(this.db, "SELECT phash FROM observations WHERE json_extract(image_json, '$.sha256') = ? LIMIT 1", sha256)
        ?.phash ?? null
    );
  }

  /** The screen of the project an observation of this screenshot belongs to (the first one made of it); null for none. */
  screenOfImage(projectId: string, sha256: string): string | null {
    return (
      one<{ screen_id: string }>(
        this.db,
        `SELECT m.screen_id FROM observations o JOIN screen_members m ON m.observation_id = o.id
          WHERE o.project_id = ? AND json_extract(o.image_json, '$.sha256') = ? ORDER BY o.rowid LIMIT 1`,
        projectId,
        sha256,
      )?.screen_id ?? null
    );
  }
}
