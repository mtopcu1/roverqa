// Element candidates and per-build element sets, kept per project and updated from what was stored since the last
// read. Observations and element outcomes are raw and append-only, so a read only parses the rows added since the
// previous one. Screen memberships are derived: when the map rewrites them (a rebuild, an invalidation), its
// membership epoch moves and the project's cache starts over from the raw rows.
import type { Screen } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, type RowOf } from '../store/rows.js';
import { type Confidence, type ElementStatus, elementKey, elsewhereOutcomes, type FrontierElement } from './frontier.js';

const CONF_RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

interface DescribedElement {
  label: string;
  type: string;
  region: string | null;
  confidence: Confidence;
}

interface ParsedObservation {
  build_id: string | null;
  elements: DescribedElement[];
}

interface ProjectCandidates {
  epoch: number;
  /** Highest observation rowid read so far. */
  obsRowid: number;
  /** Highest element outcome rowid read so far. */
  outcomeRowid: number;
  /** Observations read before the map gave them a screen: looked up again on every read until it has. */
  pending: Map<string, ParsedObservation>;
  /** Observation id -> screen id. */
  screenOf: Map<string, string>;
  /** Screen -> element key -> the element as first described (confidence: the highest seen). */
  described: Map<string, Map<string, DescribedElement>>;
  /** Screen -> build -> element keys described on that build (changed-in-build). */
  builds: Map<string, Map<string | null, Set<string>>>;
  /** Builds any observation with a screen was captured on. */
  buildIds: Set<string | null>;
  /** Element outcomes in (at, id) order: a later outcome overrides an earlier one. */
  outcomes: OutcomeRow[];
}

type OutcomeRow = RowOf<'element_outcomes'> & { rowid: number };

const LOOKUP_CHUNK = 500;

/**
 * The map steering reads: control's own (MapEngine), or the engine's while it serves the map (engine/map.ts).
 * `tables` names where screen memberships and screens live, so the same SQL runs over either.
 */
export interface SteeringMap {
  screens(projectId: string): Screen[];
  /** Moves when memberships are rewritten: cached reads start over. */
  membershipEpoch(): number;
  ids: { resolve(id: string | null | undefined): string | null; resolveTarget(targetId: string, screenId: string): string };
  tables?: MapTables;
}

/** Where memberships (`observation_id`, `screen_id`) and screens (`id`, `name`, `key_area`, `seed_only`) live. */
export interface MapTables {
  members: 'screen_members' | 'engine_screen_ids';
  screens: 'screens' | 'engine_screens';
}

export const OWN_MAP_TABLES: MapTables = { members: 'screen_members', screens: 'screens' };

export class CandidateCache {
  private readonly byProject = new Map<string, ProjectCandidates>();

  constructor(
    private db: Db,
    private map: SteeringMap,
  ) {}

  private get t(): MapTables {
    return this.map.tables ?? OWN_MAP_TABLES;
  }

  private empty(epoch: number): ProjectCandidates {
    return {
      epoch,
      obsRowid: 0,
      outcomeRowid: 0,
      pending: new Map(),
      screenOf: new Map(),
      described: new Map(),
      builds: new Map(),
      buildIds: new Set(),
      outcomes: [],
    };
  }

  /** The project's cache, brought up to date with what was stored since the last read. */
  private read(projectId: string): ProjectCandidates {
    const epoch = this.map.membershipEpoch();
    let c = this.byProject.get(projectId);
    if (!c || c.epoch !== epoch) {
      c = this.empty(epoch);
      this.byProject.set(projectId, c);
    }
    // `+o.project_id` keeps the planner on the rowid range: only the new rows are visited.
    for (const r of all<{ rowid: number; id: string; build_id: string | null; description_json: string; screen_id: string | null }>(
      this.db,
      `SELECT o.rowid AS rowid, o.id, o.build_id, o.description_json, m.screen_id FROM observations o
         LEFT JOIN ${this.t.members} m ON m.observation_id = o.id
        WHERE o.rowid > ? AND +o.project_id = ? ORDER BY o.rowid`,
      c.obsRowid,
      projectId,
    )) {
      c.obsRowid = r.rowid;
      const parsed: ParsedObservation = {
        build_id: r.build_id,
        elements: (JSON.parse(r.description_json) as { elements?: DescribedElement[] }).elements ?? [],
      };
      if (r.screen_id) this.add(c, r.id, r.screen_id, parsed);
      else c.pending.set(r.id, parsed);
    }
    if (c.pending.size > 0) {
      const ids = [...c.pending.keys()];
      for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
        const chunk = ids.slice(i, i + LOOKUP_CHUNK);
        for (const m of all<{ observation_id: string; screen_id: string }>(
          this.db,
          `SELECT observation_id, screen_id FROM ${this.t.members} WHERE observation_id IN (${chunk.map(() => '?').join(',')})`,
          ...chunk,
        )) {
          this.add(c, m.observation_id, m.screen_id, c.pending.get(m.observation_id)!);
          c.pending.delete(m.observation_id);
        }
      }
    }
    const fresh = all<OutcomeRow>(
      this.db,
      'SELECT rowid AS rowid, * FROM element_outcomes WHERE rowid > ? AND +project_id = ? ORDER BY rowid',
      c.outcomeRowid,
      projectId,
    );
    if (fresh.length > 0) {
      c.outcomeRowid = fresh[fresh.length - 1]!.rowid;
      c.outcomes.push(...fresh);
      c.outcomes.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return c;
  }

  private add(c: ProjectCandidates, observationId: string, screenId: string, o: ParsedObservation): void {
    c.screenOf.set(observationId, screenId);
    c.buildIds.add(o.build_id);
    const byBuild = c.builds.get(screenId) ?? new Map<string | null, Set<string>>();
    c.builds.set(screenId, byBuild);
    const keys = byBuild.get(o.build_id) ?? new Set<string>();
    byBuild.set(o.build_id, keys);
    for (const el of o.elements) {
      const key = elementKey(el);
      keys.add(key);
      if (!el.label?.trim()) continue;
      const m = c.described.get(screenId) ?? new Map<string, DescribedElement>();
      c.described.set(screenId, m);
      const e = m.get(key);
      if (!e) m.set(key, { label: el.label, type: el.type, region: el.region, confidence: el.confidence });
      else if (CONF_RANK[el.confidence] > CONF_RANK[e.confidence]) e.confidence = el.confidence;
    }
  }

  /** Element candidates per screen: every element any observation of the screen described, plus what trying it did. */
  elements(projectId: string): Map<string, FrontierElement[]> {
    const c = this.read(projectId);
    const byScreen = new Map<string, Map<string, FrontierElement>>();
    for (const [sid, m] of c.described) {
      const els = new Map<string, FrontierElement>();
      for (const [key, d] of m) {
        els.set(key, { screen_id: sid, key, ...d, status: 'untried', hover: null });
      }
      byScreen.set(sid, els);
    }
    const slot = (screenId: string, key: string, init: () => FrontierElement): FrontierElement => {
      const m = byScreen.get(screenId) ?? new Map<string, FrontierElement>();
      byScreen.set(screenId, m);
      const e = m.get(key) ?? init();
      m.set(key, e);
      return e;
    };
    // Where each exit led (by screen name), for "same control leads to X elsewhere".
    const exitTo = new Map<string, string>();
    let names: Map<string, string> | null = null;
    for (const o of c.outcomes) {
      const screenId = c.screenOf.get(o.observation_id);
      if (!screenId) continue;
      const e = slot(screenId, o.element_key, () => ({
        screen_id: screenId,
        key: o.element_key,
        label: o.label,
        type: o.type,
        region: o.region,
        confidence: (o.confidence_after as Confidence | null) ?? 'medium',
        status: 'untried',
        hover: null,
      }));
      if (o.probe === 'hover') {
        e.hover = o.outcome === 'hover_feedback' ? 'feedback' : 'none';
        if (o.confidence_after) e.confidence = o.confidence_after as Confidence;
      } else {
        e.status = (o.outcome === 'dead_control_candidate' ? 'dead_candidate' : o.outcome) as ElementStatus;
      }
      if (o.probe !== 'act' || o.outcome !== 'exit' || !o.to_observation_id) continue;
      const to = c.screenOf.get(o.to_observation_id);
      if (!to) continue;
      names ??= new Map(
        all<{ id: string; name: string }>(this.db, `SELECT id, name FROM ${this.t.screens} WHERE project_id = ?`, projectId).map((s) => [
          s.id,
          s.name,
        ]),
      );
      const name = names.get(to);
      if (name !== undefined) exitTo.set(`${screenId}#${o.element_key}`, name);
    }
    const flat = [...byScreen.values()].flatMap((m) => [...m.values()]);
    const elsewhere = elsewhereOutcomes(flat);
    const out = new Map<string, FrontierElement[]>();
    for (const [sid, m] of byScreen) {
      const list = [...m.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
      for (const e of list) {
        const x = elsewhere(e);
        if (x?.outcome === 'exit') {
          const src = flat.find((f) => f.key === e.key && f.screen_id !== e.screen_id && f.status === 'exit');
          x.to = src ? (exitTo.get(`${src.screen_id}#${src.key}`) ?? null) : null;
        }
        e.elsewhere = x;
      }
      out.set(sid, list);
    }
    return out;
  }

  /**
   * Screens that changed in this build: their described element set differs from earlier builds, or they appear
   * only in this build while earlier builds were explored too.
   */
  changedScreens(projectId: string, buildId: string | null): Set<string> {
    const out = new Set<string>();
    if (!buildId) return out;
    const c = this.read(projectId);
    if (![...c.buildIds].some((b) => b !== buildId)) return out;
    for (const [sid, byBuild] of c.builds) {
      const now = byBuild.get(buildId);
      if (!now) continue;
      const before = new Set<string>();
      let seenBefore = false;
      for (const [b, keys] of byBuild) {
        if (b === buildId) continue;
        seenBefore = true;
        for (const k of keys) before.add(k);
      }
      const differs = now.size !== before.size || [...now].some((k) => !before.has(k));
      if (!seenBefore || (before.size > 0 && differs)) out.add(sid);
    }
    return out;
  }
}
