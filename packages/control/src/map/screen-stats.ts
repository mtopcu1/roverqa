// Screen stats (visits, observations, first/last seen, scroll coverage). A rebuild recomputes them from all members;
// ingesting one observation folds it into its screen's row, so the cost does not grow with the screen's history.
import type { Db } from '../db/migrate.js';
import { json, one, type RowOf } from '../store/rows.js';

type Stats = Pick<
  RowOf<'screens'>,
  'visit_count' | 'observation_count' | 'first_seen_at' | 'last_seen_at' | 'regions_seen_json' | 'has_unseen_scroll'
>;
type Member = Pick<RowOf<'observations'>, 'step_id' | 'captured_at' | 'scroll_json' | 'description_json'>;

const UPDATE = `UPDATE screens SET visit_count=?, observation_count=?, first_seen_at=?, last_seen_at=?, regions_seen_json=?,
  has_unseen_scroll=?, derivation_id=? WHERE id=?`;

/** Running scroll facts of a screen: the scrolled bands seen (tenths), whether it scrolls, whether its bottom was seen. */
interface Scroll {
  bands: Set<number>;
  scrollable: boolean;
  bottomSeen: boolean;
}

function addScroll(acc: Scroll, m: Member): void {
  const d = JSON.parse(m.description_json);
  if (!d.scrollable?.vertical) return;
  acc.scrollable = true;
  acc.bands.add(Math.min(9, Math.floor((JSON.parse(m.scroll_json).vertical ?? 0) * 10)));
  if (d.more_content?.below === false) acc.bottomSeen = true;
}

const bandsJson = (acc: Scroll) => json([...acc.bands].sort((a, b) => a - b));
const unseen = (acc: Scroll) => (acc.scrollable && !acc.bottomSeen ? 1 : 0);

/** Recompute the stats of these screens from all their members (a rebuild). */
export function refreshScreenStats(db: Db, screenIds: string[], drvId: string): void {
  const q = db.prepare(
    `SELECT o.step_id, o.captured_at, o.scroll_json, o.description_json FROM screen_members m
       JOIN observations o ON o.id = m.observation_id WHERE m.screen_id = ?`,
  );
  const upd = db.prepare(UPDATE);
  for (const id of new Set(screenIds)) {
    const rows = q.all(id) as Member[];
    const stepIds = new Set<string>();
    const acc: Scroll = { bands: new Set(), scrollable: false, bottomSeen: false };
    let first: string | null = null;
    let last: string | null = null;
    for (const r of rows) {
      stepIds.add(r.step_id);
      if (!first || r.captured_at < first) first = r.captured_at;
      if (!last || r.captured_at > last) last = r.captured_at;
      addScroll(acc, r);
    }
    upd.run(stepIds.size, rows.length, first, last, bandsJson(acc), unseen(acc), drvId, id);
  }
}

/**
 * Fold one new member into its screen's stats: the same values `refreshScreenStats` computes, from the screen row,
 * the observation and one indexed lookup. O(1), however many members the screen has.
 */
export function foldScreenStats(db: Db, screenId: string, obsId: string, created: boolean, drvId: string): void {
  const s = one<Stats>(
    db,
    'SELECT visit_count, observation_count, first_seen_at, last_seen_at, regions_seen_json, has_unseen_scroll FROM screens WHERE id = ?',
    screenId,
  );
  const o = one<Member>(db, 'SELECT step_id, captured_at, scroll_json, description_json FROM observations WHERE id = ?', obsId);
  if (!s || !o) return;
  // A new screen has this one member, whatever an older row with its id said.
  const fresh = created || s.observation_count === 0;
  // A step with an earlier member on this screen is already one visit.
  const seenStep =
    !fresh &&
    !!one(
      db,
      `SELECT 1 FROM observations x JOIN screen_members m ON m.observation_id = x.id
         WHERE x.step_id = ? AND x.id != ? AND m.screen_id = ? LIMIT 1`,
      o.step_id,
      obsId,
      screenId,
    );
  // Bands are recorded exactly for scrollable members, so "scrollable" and "bottom seen" follow from the row.
  const bands = new Set<number>(fresh ? [] : JSON.parse(s.regions_seen_json));
  const acc: Scroll = { bands, scrollable: bands.size > 0, bottomSeen: bands.size > 0 && s.has_unseen_scroll === 0 };
  addScroll(acc, o);
  const keep = (v: string | null, better: (a: string) => boolean) => (!fresh && v && better(v) ? v : o.captured_at);
  db.prepare(UPDATE).run(
    fresh ? 1 : s.visit_count + (seenStep ? 0 : 1),
    fresh ? 1 : s.observation_count + 1,
    keep(s.first_seen_at, (v) => v < o.captured_at),
    keep(s.last_seen_at, (v) => v > o.captured_at),
    bandsJson(acc),
    unseen(acc),
    drvId,
    screenId,
  );
}
