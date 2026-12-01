// The map's HTTP read views and point lookups, over the engine's map (engine/map-store.ts) instead of control's own
// derived tables. Observations stay raw in control; engine_screen_ids says which engine screen each one is on.
import type { ApiResponse, EngineMapState, IdentityKey, Screen, ScreenMember } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { ObservationFilter } from '../map/views.js';
import { all, observationFromRow, one, type RowOf } from '../store/rows.js';
import { notFound } from '../util/errors.js';
import type { EngineMapStore } from './map-store.js';

type ObservationView = ApiResponse<'getScreen'>['observations'][number];
type ObservationRow = RowOf<'observations'> & { engine_screen_id: string | null };

const marks = (n: number) => Array.from({ length: n }, () => '?').join(',');

export class EngineMapViews {
  constructor(
    private readonly db: Db,
    private readonly store: EngineMapStore,
  ) {}

  /** `getMap` from the engine's map; an empty map until the engine sent one. */
  snapshot(projectId: string, activeClaims: ApiResponse<'getMap'>['active_claims']): ApiResponse<'getMap'> {
    const s = this.store.state(projectId);
    return {
      project_id: projectId,
      map_version: s?.map_version ?? 0,
      derivation: s?.derivation ?? null,
      screens: s?.screens ?? [],
      transitions: s?.transitions ?? [],
      flows: s?.flows ?? [],
      // The engine keeps no grey zone: nothing waits for a review.
      open_uncertain_pairs: 0,
      active_claims: activeClaims,
    };
  }

  /** One screen with its latest observations, edges, flows and findings (`getScreen`). */
  screen(id: string): ApiResponse<'getScreen'> {
    const hit = this.store.screen(id);
    if (!hit) throw notFound('screen', id);
    const { screen, state } = hit;
    const rows = all<ObservationRow>(
      this.db,
      `SELECT o.rowid AS rowid, o.*, e.screen_id AS engine_screen_id FROM observations o
         JOIN engine_screen_ids e ON e.observation_id = o.id
        WHERE e.screen_id = ? ORDER BY o.captured_at DESC LIMIT 50`,
      id,
    );
    const byTraversals = (a: { traversals: number; id: string }, b: { traversals: number; id: string }) =>
      b.traversals - a.traversals || (a.id < b.id ? -1 : 1);
    return {
      screen,
      observations: rows.map((r) => this.view(r, state)),
      outgoing: state.transitions.filter((t) => t.from_screen_id === id).sort(byTraversals),
      incoming: state.transitions.filter((t) => t.to_screen_id === id).sort(byTraversals),
      flows: state.flows.filter((f) => f.screen_ids.includes(id)),
      finding_ids: all<{ id: string }>(this.db, 'SELECT id FROM findings WHERE screen_id = ? ORDER BY reported_at DESC', id).map(
        (x) => x.id,
      ),
    };
  }

  /** A page of a project's observations, oldest first, with the engine screen each one is on. */
  observations(
    projectId: string,
    filter: ObservationFilter,
    page: { offset: number; limit: number },
  ): { items: ObservationView[]; total: number } {
    const conds: [string, unknown][] = [
      ['o.project_id = ?', projectId],
      ['e.screen_id = ?', filter.screen_id],
      ['o.session_id = ?', filter.session_id],
    ];
    const used = conds.filter(([, v]) => v !== undefined && v !== null);
    const sql = `SELECT o.rowid AS rowid, o.*, e.screen_id AS engine_screen_id FROM observations o
      LEFT JOIN engine_screen_ids e ON e.observation_id = o.id WHERE ${used.map(([c]) => c).join(' AND ')} ORDER BY o.captured_at, o.id`;
    const args = used.map(([, v]) => v);
    const rows = all<ObservationRow>(this.db, `${sql} LIMIT ? OFFSET ?`, ...args, page.limit, page.offset);
    const total = one<{ n: number }>(this.db, `SELECT COUNT(*) AS n FROM (${sql})`, ...args)!.n;
    const state = this.store.state(projectId);
    return { items: rows.map((r) => this.view(r, state)), total };
  }

  screensById(ids: readonly string[]): Map<string, Screen> {
    const out = new Map<string, Screen>();
    for (const id of new Set(ids)) {
      const hit = this.store.screen(id);
      if (hit) out.set(id, hit.screen);
    }
    return out;
  }

  /** Ids of the project's screens with this identity key (no overlay matches no overlay only). */
  screensWithKey(projectId: string, key: IdentityKey): string[] {
    return this.store
      .screens(projectId)
      .filter(
        (s) =>
          s.identity_key.area === key.area && s.identity_key.kind === key.kind && (s.identity_key.overlay ?? '') === (key.overlay ?? ''),
      )
      .map((s) => s.id)
      .sort();
  }

  /** Screens these sessions reached, screens first seen in them, and the project's flows they cover. */
  sessionCoverage(projectId: string, sessionIds: readonly string[]): { visited: number; discovered: number; flows: number } {
    if (!sessionIds.length) return { visited: 0, discovered: 0, flows: 0 };
    const inSessions = `(${marks(sessionIds.length)})`;
    const visited = one<{ n: number }>(
      this.db,
      `SELECT COUNT(DISTINCT e.screen_id) AS n FROM observations o JOIN engine_screen_ids e ON e.observation_id = o.id
        WHERE o.session_id IN ${inSessions}`,
      ...sessionIds,
    )!.n;
    const state = this.store.state(projectId);
    const canon = (state?.screens ?? []).map((s) => s.canonical_observation_id).filter((x): x is string => !!x);
    const discovered = canon.length
      ? one<{ n: number }>(
          this.db,
          `SELECT COUNT(*) AS n FROM observations WHERE id IN (${marks(canon.length)}) AND session_id IN ${inSessions}`,
          ...canon,
          ...sessionIds,
        )!.n
      : 0;
    const sessions = new Set(sessionIds);
    const flows = (state?.flows ?? []).filter((f) => f.session_ids.some((s) => sessions.has(s))).length;
    return { visited, discovered, flows };
  }

  private view(r: ObservationRow, state: EngineMapState | null): ObservationView {
    const { engine_screen_id, ...row } = r;
    const screen = engine_screen_id ? state?.screens.find((s) => s.id === engine_screen_id) : undefined;
    const member: ScreenMember | null =
      engine_screen_id && screen
        ? { observation_id: r.id, screen_id: engine_screen_id, method: 'exact_key', similarity: null, derivation_id: screen.derivation_id }
        : null;
    return { observation: observationFromRow(row as RowOf<'observations'>), member };
  }
}
