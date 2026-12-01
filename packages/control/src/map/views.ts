// Read views of the derived map for the HTTP API (getMap, getScreen, listObservations, corrections, uncertain pairs).
// The default MapProvider serves these; they read the map tables only through here, so the routes never touch them.
import type { ApiResponse, Derivation, MapCorrection, Screen, UncertainPair } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import {
  all,
  correctionFromRow,
  count,
  flowFromRow,
  memberFromRow,
  observationFromRow,
  one,
  pairFromRow,
  type RowOf,
  screenFromRow,
  transitionFromRow,
} from '../store/rows.js';
import { notFound } from '../util/errors.js';

type ObservationView = ApiResponse<'getScreen'>['observations'][number];

/** Filters of `listObservations`; unset ones match everything. */
export interface ObservationFilter {
  screen_id?: string | null;
  session_id?: string | null;
}

/**
 * A page of a project's observations, oldest first, filtered by screen and session: `join` names the table that says
 * which screen an observation is on (`screen` is its column), `columns` what to select.
 */
export function observationPage<T>(
  db: Db,
  q: { columns: string; join: string; screen: string },
  projectId: string,
  filter: ObservationFilter,
  page: { offset: number; limit: number },
): { rows: T[]; total: number } {
  const conds: [string, unknown][] = [
    ['o.project_id = ?', projectId],
    [`${q.screen} = ?`, filter.screen_id],
    ['o.session_id = ?', filter.session_id],
  ];
  const used = conds.filter(([, v]) => v !== undefined && v !== null);
  const sql = `SELECT ${q.columns} FROM observations o LEFT JOIN ${q.join} WHERE ${used.map(([c]) => c).join(' AND ')} ORDER BY o.captured_at, o.id`;
  const args = used.map(([, v]) => v);
  return {
    rows: all<T>(db, `${sql} LIMIT ? OFFSET ?`, ...args, page.limit, page.offset),
    total: count(db, `SELECT COUNT(*) AS n FROM (${sql})`, ...args),
  };
}

export class MapViews {
  constructor(
    private db: Db,
    /** The embedder model name flows carry (flowFromRow). */
    private model: () => string,
  ) {}

  /** The map snapshot of `getMap`, from the map's own reads plus the derived tables. */
  snapshot(
    projectId: string,
    head: { map_version: number; derivation: Derivation | null; screens: Screen[] },
    activeClaims: ApiResponse<'getMap'>['active_claims'],
  ): ApiResponse<'getMap'> {
    const model = this.model();
    return {
      project_id: projectId,
      ...head,
      transitions: all<RowOf<'transitions'>>(
        this.db,
        'SELECT * FROM transitions WHERE project_id = ? ORDER BY from_screen_id, action, to_screen_id',
        projectId,
      ).map(transitionFromRow),
      flows: all<RowOf<'flows'>>(this.db, 'SELECT rowid, * FROM flows WHERE project_id = ? ORDER BY times_covered DESC, id', projectId).map(
        (r) => flowFromRow(r, model),
      ),
      open_uncertain_pairs: one<{ n: number }>(
        this.db,
        "SELECT COUNT(*) AS n FROM uncertain_pairs WHERE project_id = ? AND status = 'open'",
        projectId,
      )!.n,
      active_claims: activeClaims,
      derived_by: 'control',
    };
  }

  private observationView(r: RowOf<'observations'>): ObservationView {
    const m = one<RowOf<'screen_members'>>(this.db, 'SELECT * FROM screen_members WHERE observation_id = ?', r.id);
    return { observation: observationFromRow(r), member: m ? memberFromRow(m) : null };
  }

  /** One screen with its latest observations, edges, flows and findings (`getScreen`). */
  screen(id: string): ApiResponse<'getScreen'> {
    const r = one<RowOf<'screens'>>(this.db, 'SELECT * FROM screens WHERE id = ?', id);
    if (!r) throw notFound('screen', id);
    const screen: Screen = screenFromRow(r);
    const obs = all<RowOf<'observations'>>(
      this.db,
      'SELECT o.rowid AS rowid, o.* FROM observations o JOIN screen_members m ON m.observation_id = o.id WHERE m.screen_id = ? ORDER BY o.captured_at DESC LIMIT 50',
      id,
    ).map((o) => this.observationView(o));
    return {
      screen,
      observations: obs,
      outgoing: all<RowOf<'transitions'>>(
        this.db,
        'SELECT * FROM transitions WHERE from_screen_id = ? ORDER BY traversals DESC, id',
        id,
      ).map(transitionFromRow),
      incoming: all<RowOf<'transitions'>>(this.db, 'SELECT * FROM transitions WHERE to_screen_id = ? ORDER BY traversals DESC, id', id).map(
        transitionFromRow,
      ),
      flows: all<RowOf<'flows'>>(
        this.db,
        'SELECT rowid, * FROM flows WHERE project_id = ? ORDER BY times_covered DESC, id',
        screen.project_id,
      )
        .filter((f) => (JSON.parse(f.screen_ids_json) as string[]).includes(id))
        .map((f) => flowFromRow(f, this.model())),
      finding_ids: all<{ id: string }>(this.db, 'SELECT id FROM findings WHERE screen_id = ? ORDER BY reported_at DESC', id).map(
        (x) => x.id,
      ),
    };
  }

  /** A page of a project's observations, oldest first, with the screen each one is a member of. */
  observations(
    projectId: string,
    filter: ObservationFilter,
    page: { offset: number; limit: number },
  ): { items: ObservationView[]; total: number } {
    const { rows, total } = observationPage<RowOf<'observations'>>(
      this.db,
      { columns: 'o.rowid AS rowid, o.*', join: 'screen_members m ON m.observation_id = o.id', screen: 'm.screen_id' },
      projectId,
      filter,
      page,
    );
    return { items: rows.map((r) => this.observationView(r)), total };
  }

  corrections(projectId: string): MapCorrection[] {
    return all<RowOf<'corrections'>>(this.db, 'SELECT * FROM corrections WHERE project_id = ? ORDER BY created_at, id', projectId).map(
      correctionFromRow,
    );
  }

  uncertainPairs(projectId: string, status?: UncertainPair['status'] | null): UncertainPair[] {
    const args: unknown[] = [projectId];
    if (status) args.push(status);
    return all<RowOf<'uncertain_pairs'>>(
      this.db,
      `SELECT * FROM uncertain_pairs WHERE project_id = ?${status ? ' AND status = ?' : ''} ORDER BY created_at, id`,
      ...args,
    ).map(pairFromRow);
  }
}
