// What memory answers the brain, computed from a map's screens, transitions and flows. Pure: control's own map
// (memory.ts) and the engine's (engine/map.ts) gather the inputs, these shape the answer the same way.
import {
  areaBucket,
  type Claim,
  type FindingStatus,
  type RpcParams,
  type RpcResult,
  type Screen,
  sameArea,
  type Transition,
} from '@roverqa/shared';
import { ControlError } from '../util/errors.js';

/** memory.route options that are not part of the RPC (control-internal callers). */
export interface RouteOptions {
  /** Leave out browser Back transitions (repro paths: a fresh app has no history). */
  noBack?: boolean;
}

/** `claimedByOther` holds area buckets (`areaBucket`). */
export function screenSummary(s: Screen, claimedByOther: Set<string>) {
  return {
    screen_id: s.id,
    name: s.name,
    area: s.identity_key.area,
    kind: s.identity_key.kind,
    visits: s.visit_count,
    last_seen_at: s.last_seen_at,
    has_unseen_scroll: s.has_unseen_scroll,
    claimed_by_other: claimedByOther.has(areaBucket(s.identity_key.area)),
  };
}

export interface RecallInput {
  p: RpcParams<'memory.recall'>;
  screens: Screen[];
  flows: { intent: string; times_covered: number; screen_ids: string[] }[];
  findings: { id: string; title: string; status: string; screen_id: string | null }[];
  claims: Claim[];
}

/** `memory.recall`: the screens (least visited first), flows covered, open findings, claims and suggestions. */
export function recallAnswer({ p, screens: all_, flows: allFlows, findings: open, claims }: RecallInput): RpcResult<'memory.recall'> {
  const area = p.area?.trim().toLowerCase();
  const otherAreas = new Set(claims.filter((c) => c.job_id !== p.job_id).map((c) => areaBucket(c.area)));
  const screens = all_
    .filter((s) => !area || sameArea(s.identity_key.area, area))
    .sort((a, b) => a.visit_count - b.visit_count || a.name.localeCompare(b.name))
    .map((s) => screenSummary(s, otherAreas));
  const byId = new Map(all_.map((s) => [s.id, s]));
  const flows = allFlows
    .filter((f) => !area || f.screen_ids.some((id) => sameArea(byId.get(id)?.identity_key.area ?? null, area)))
    .map((f) => ({ intent: f.intent, times_covered: f.times_covered }));
  const findings = open.map((f) => ({
    finding_id: f.id,
    title: f.title,
    status: f.status as FindingStatus,
    screen_name: f.screen_id ? (byId.get(f.screen_id)?.name ?? null) : null,
  }));
  const vocabulary = [...new Set(all_.map((s) => s.identity_key.area))].sort();
  const suggestions: string[] = [];
  const least = screens.filter((s) => !s.claimed_by_other).slice(0, 3);
  if (least.length > 0) suggestions.push(`Least visited: ${least.map((s) => `${s.name} (${s.visits}×)`).join(', ')}`);
  const unscrolled = screens.filter((s) => s.has_unseen_scroll).slice(0, 3);
  if (unscrolled.length > 0) suggestions.push(`Not scrolled to the end yet: ${unscrolled.map((s) => s.name).join(', ')}`);
  const free = vocabulary.filter((a) => !otherAreas.has(areaBucket(a)));
  if (otherAreas.size > 0 && free.length > 0) suggestions.push(`Areas nobody else is exploring: ${free.join(', ')}`);
  return {
    screens,
    flows_tested: flows,
    open_findings: findings,
    claimed_areas: claims.map((c) => ({ area: c.area, mine: c.job_id === p.job_id })),
    vocabulary,
    suggestions,
  };
}

export interface RouteInput {
  /** to_screen_id and from_screen_id already resolved to today's ids. */
  p: RpcParams<'memory.route'>;
  transitions: Transition[];
  /** Transition ids that broke on replay since their last traversal. */
  broken: Set<string>;
  /** The screen most sessions start on (asked only when the route from the current screen fails). */
  start: () => string | null;
  opts?: RouteOptions;
}

/**
 * Shortest known route (fewest transitions; deterministic edges and more traversals preferred) as replayable actions.
 * Broken edges are avoided; they are used only when no other path exists. Null when no route is known.
 */
export function shortestRoute({ p, transitions, broken, start, opts = {} }: RouteInput): RpcResult<'memory.route'> | null {
  const all_ = transitions
    .filter((t) => t.from_screen_id !== t.to_screen_id)
    // Repro paths never use browser Back: on a fresh app there is no history to go back through.
    .filter((t) => !(opts.noBack && t.action_kind === 'back'))
    .sort((a, b) => Number(a.nondeterministic) - Number(b.nondeterministic) || b.traversals - a.traversals || (a.id < b.id ? -1 : 1));
  const healthy = all_.filter((t) => !broken.has(t.id));
  return routeOver(healthy, p, start) ?? routeOver(all_, p, start);
}

function routeOver(edges: Transition[], p: RpcParams<'memory.route'>, start: () => string | null): RpcResult<'memory.route'> | null {
  const out = new Map<string, Transition[]>();
  for (const e of edges) out.set(e.from_screen_id, [...(out.get(e.from_screen_id) ?? []), e]);
  const bfs = (from: string) => {
    if (from === p.to_screen_id) return [];
    const prev = new Map<string, Transition>();
    const seen = new Set([from]);
    const queue = [from];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const e of out.get(cur) ?? []) {
        if (seen.has(e.to_screen_id)) continue;
        seen.add(e.to_screen_id);
        prev.set(e.to_screen_id, e);
        if (e.to_screen_id === p.to_screen_id) {
          const path = [];
          for (let at = p.to_screen_id; at !== from; at = prev.get(at)!.from_screen_id) path.unshift(prev.get(at)!);
          return path;
        }
        queue.push(e.to_screen_id);
      }
    }
    return null;
  };
  const fmt = (path: Transition[]) =>
    path.map((t) => ({
      transition_id: t.id,
      from_screen_id: t.from_screen_id,
      to_screen_id: t.to_screen_id,
      action: t.action,
      replay: t.replay,
    }));
  if (p.from_screen_id) {
    const path = bfs(p.from_screen_id);
    if (path) return { path: fmt(path), from_start: false };
  }
  const s = start();
  const path = s ? bfs(s) : null;
  return path ? { path: fmt(path), from_start: true } : null;
}

export function notRoutable(screenId: string): never {
  throw new ControlError('not_found', `no known route to ${screenId}`);
}
