// The frontier (spec §21.2): open exits scored by code, so the brain judges from grounded data. Pure functions
// over a snapshot of memory, so scoring, the diversity brake and the random share are testable on synthetic maps.
import { stripContent } from '../memory/identity.js';

export type Confidence = 'high' | 'medium' | 'low';
export type ElementStatus = 'untried' | 'exit' | 'local' | 'inert' | 'dead_candidate';

export interface FrontierScreen {
  id: string;
  name: string;
  area: string;
  visits: number;
  has_unseen_scroll: boolean;
  regions_seen: number[];
  seed_only: boolean;
  changed_in_build: string | null;
}

/** An element candidate on a screen, aggregated over the screen's observations and outcome history. */
export interface FrontierElement {
  screen_id: string;
  key: string;
  label: string;
  type: string;
  region: string | null;
  confidence: Confidence;
  status: ElementStatus;
  /** Hover pre-check result (spec §21.4); null = not hovered. */
  hover: 'feedback' | 'none' | null;
  /**
   * What the same control (same key) did on other screens: nav bars repeat, and so do filters and row links.
   * `to` names the screen an exit led to.
   */
  elsewhere?: { outcome: 'exit' | 'local' | 'inert'; to: string | null } | null;
}

/** Control types that navigate the same way wherever they appear (nav bars, tabs, menus). */
const NAV_TYPES = new Set(['link', 'tab', 'menu_item', 'icon']);

/** Aggregate what each control key did on any screen (first exit wins over local/inert). */
export function elsewhereOutcomes(elements: FrontierElement[], screenName: (id: string) => string | null = () => null) {
  const byKey = new Map<string, { screen_id: string; outcome: 'exit' | 'local' | 'inert'; to: string | null }[]>();
  for (const e of elements) {
    if (e.status !== 'exit' && e.status !== 'local' && e.status !== 'inert') continue;
    byKey.set(e.key, [
      ...(byKey.get(e.key) ?? []),
      { screen_id: e.screen_id, outcome: e.status, to: e.status === 'exit' ? screenName(e.screen_id) : null },
    ]);
  }
  return (e: FrontierElement): FrontierElement['elsewhere'] => {
    const others = (byKey.get(e.key) ?? []).filter((o) => o.screen_id !== e.screen_id);
    if (others.length === 0) return null;
    const exit = others.find((o) => o.outcome === 'exit');
    return exit ? { outcome: 'exit', to: exit.to } : { outcome: others[0]!.outcome, to: null };
  };
}

export interface FrontierConfig {
  limit: number;
  /** An area above this share of the agent's steps is braked (spec §21.8). */
  brake_share: number;
  /** The brake needs this many steps of the agent before it judges shares. */
  brake_min_steps: number;
  /** Share of shortlist slots drawn score-weighted at random (spec §21.9). */
  random_share: number;
  /** At most this many targets per screen, so one shortlist spreads out. */
  per_screen: number;
}

export const DEFAULT_FRONTIER: FrontierConfig = { limit: 5, brake_share: 0.25, brake_min_steps: 20, random_share: 0.2, per_screen: 2 };

export interface FrontierInput {
  screens: FrontierScreen[];
  elements: FrontierElement[];
  current_screen_id: string | null;
  /** Hops from the current screen over known transitions; missing = unreachable (route from start). */
  distance: Map<string, number>;
  /** Targets (target ids) other agents hold a lease on: never offered. */
  claimed_targets: Set<string>;
  /** Areas other agents claimed: offered, but scored down. */
  claimed_areas: Set<string>;
  persona_text: string;
  build_id: string | null;
  /** This agent's steps per area (spec §21.8). */
  area_steps: Map<string, number>;
  /** `areaKey`s the brake never brakes: a mission's target areas (see missionAreas). */
  brake_exempt?: Set<string>;
  cfg: FrontierConfig;
  /** Uniform [0, 1); seeded by the caller so a shortlist is reproducible. */
  rng: () => number;
}

export interface FrontierTarget {
  target_id: string;
  screen_id: string;
  screen_name: string;
  area: string;
  kind: 'element' | 'scroll' | 'hover' | 'screen';
  element: { label: string; type: string; region: string | null } | null;
  element_key: string | null;
  region_band: number | null;
  score: number;
  reason: string;
  random: boolean;
}

export interface FrontierResult {
  targets: FrontierTarget[];
  brake: { area: string; share: number } | null;
  /** All open exits before the brake and claims, for metrics and the brief. */
  open_exits: number;
}

export const targetId = (screenId: string, kind: FrontierTarget['kind'], key: string | number) => `${screenId}#${kind}:${key}`;

/** Element key: type + stripped label; rows and cards are one candidate per region (one row stands for all). */
export function elementKey(e: { label: string; type: string; region: string | null }): string {
  if (e.type === 'row' || e.type === 'card') return `${e.type}|${stripContent(e.region) || 'main'}`;
  return `${e.type}|${stripContent(e.label) || e.label.trim().toLowerCase()}`;
}

const CONF_BONUS: Record<Confidence, number> = { high: 0.3, medium: 0.15, low: 0 };

/**
 * How likely a control type leads somewhere (an exit) rather than changing the screen in place. Inputs, toggles and
 * selects are worked through by the arrival checklist on the screen; as frontier targets they rank last.
 */
const TYPE_PRIOR: Record<string, number> = {
  link: 0.5,
  tab: 0.45,
  row: 0.45,
  card: 0.45,
  menu_item: 0.4,
  button: 0.1,
  icon: 0.1,
  other: -0.2,
  text: -0.3,
  select: -0.4,
  checkbox: -0.5,
  toggle: -0.5,
  input: -0.5,
};

function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .filter((t) => t.length >= 4),
  );
}

/**
 * Labels that are content, not controls: an email address, a caption ending in ":", an id or number, a sentence.
 * Seen live: a sign-in page's demo-account hint was described as two "other" elements.
 */
export function looksLikeContent(label: string): boolean {
  const l = label.trim();
  return l.includes('@') || l.endsWith(':') || (l.match(/\d/g)?.length ?? 0) >= 3 || l.length > 48;
}

/** Every open exit with its score and reason, before claims, brake and selection. */
export function scoreOpenExits(input: FrontierInput): FrontierTarget[] {
  const screens = new Map(input.screens.map((s) => [s.id, s]));
  const persona = tokens(input.persona_text);
  const out: FrontierTarget[] = [];
  const common = (s: FrontierScreen, reasons: string[]): number => {
    let score = 0;
    const fewVisits = 0.6 / (1 + s.visits);
    score += fewVisits;
    if (s.visits <= 1) reasons.push(s.visits === 0 ? 'screen never visited' : 'screen visited once');
    if (input.build_id && s.changed_in_build === input.build_id) {
      score += 0.6;
      reasons.push('changed in this build');
    }
    const d = s.id === input.current_screen_id ? 0 : input.distance.get(s.id);
    // Getting there costs a step per hop (route_to), so nearby open exits win over equal ones far away.
    if (d === 0) {
      score += 0.3;
      reasons.push('on this screen');
    } else if (d === undefined) score -= 1;
    else score -= Math.min(1, 0.2 * d);
    if (input.claimed_areas.has(s.area)) {
      score -= 0.8;
      reasons.push('area claimed by another agent');
    }
    return score;
  };
  const personaFit = (text: string): boolean => {
    for (const t of tokens(text)) if (persona.has(t)) return true;
    return false;
  };

  for (const e of input.elements) {
    if (e.status !== 'untried') continue;
    if (e.type === 'text' && e.confidence !== 'high') continue;
    if (looksLikeContent(e.label)) continue;
    if (e.hover === 'none' && e.confidence === 'low') continue;
    const s = screens.get(e.screen_id);
    if (!s) continue;
    const hover = e.confidence !== 'high' && e.hover === null;
    const kind: FrontierTarget['kind'] = hover ? 'hover' : 'element';
    const reasons = [hover ? `untried ${e.type} "${e.label}" (check hover first)` : `untried ${e.type} "${e.label}"`];
    let score = hover ? 0.9 : 1;
    score += CONF_BONUS[e.confidence];
    if (e.confidence === 'high') reasons.push('looks clickable');
    score += TYPE_PRIOR[e.type] ?? 0;

    if (e.elsewhere?.outcome === 'exit' && NAV_TYPES.has(e.type)) {
      score -= 1;
      reasons.push(e.elsewhere.to ? `same control leads to ${e.elsewhere.to} elsewhere` : 'same control is a known exit elsewhere');
    } else if (e.elsewhere?.outcome === 'exit') {
      score += 0.3;
      reasons.push('same control opened a screen elsewhere');
    } else if (e.elsewhere) {
      score -= 0.6;
      reasons.push('same control changed nothing new elsewhere');
    }
    if (e.hover === 'feedback') {
      score += 0.3;
      reasons.push('reacts to hover');
    }
    if (personaFit(`${e.label} ${e.type} ${s.area}`)) {
      score += 0.3;
      reasons.push('fits the persona');
    }
    score += common(s, reasons);
    out.push({
      target_id: targetId(s.id, kind, e.key),
      screen_id: s.id,
      screen_name: s.name,
      area: s.area,
      kind,
      element: { label: e.label, type: e.type, region: e.region },
      element_key: e.key,
      region_band: null,
      score,
      reason: reasons.join('; '),
      random: false,
    });
  }

  const withElements = new Set(input.elements.map((e) => e.screen_id));
  for (const s of input.screens) {
    if (s.has_unseen_scroll) {
      const band = [...Array(10).keys()].find((b) => !s.regions_seen.includes(b)) ?? 9;
      const unseen = 10 - new Set(s.regions_seen).size;
      const reasons = [`unscrolled region (band ${band}, ${unseen}/10 unseen)`];
      const score = 0.7 + 0.03 * unseen + common(s, reasons);
      out.push({ ...screenTarget(s, 'scroll', band), region_band: band, score, reason: reasons.join('; ') });
    }
    if (s.seed_only) {
      const reasons = ['seed map hint: never reached'];
      out.push({ ...screenTarget(s, 'screen', 'seed'), score: 1.4 + common(s, reasons), reason: reasons.join('; ') });
    } else if (!withElements.has(s.id) && s.visits <= 2) {
      // Descriptions without elements (older data): the screen itself is the open exit while it is rarely visited.
      const reasons = ['few visits; elements not described yet'];
      out.push({ ...screenTarget(s, 'screen', 'visit'), score: 0.6 + common(s, reasons), reason: reasons.join('; ') });
    }
  }
  return out;
}

function screenTarget(s: FrontierScreen, kind: 'scroll' | 'screen', key: string | number): FrontierTarget {
  return {
    target_id: targetId(s.id, kind, key),
    screen_id: s.id,
    screen_name: s.name,
    area: s.area,
    kind,
    element: null,
    element_key: null,
    region_band: null,
    score: 0,
    reason: '',
    random: false,
  };
}

/**
 * Areas that differ only in case or a plural "s" are one area for the brake and the metrics: describers name the
 * same part of an app "Tasks" on the list and "Task" on a record (the agent's "move on" check compares the same way).
 */
export const areaKey = (area: string): string => area.trim().toLowerCase().replace(/s$/, '');

/** Steps per area with `areaKey` variants merged under the variant that has the most steps. */
export function mergeAreas(areaSteps: Map<string, number>): Map<string, number> {
  const groups = new Map<string, [string, number][]>();
  for (const [area, n] of areaSteps) {
    const k = areaKey(area);
    groups.set(k, [...(groups.get(k) ?? []), [area, n]]);
  }
  const out = new Map<string, number>();
  for (const variants of groups.values()) {
    variants.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    out.set(
      variants[0]![0],
      variants.reduce((sum, v) => sum + v[1], 0),
    );
  }
  return out;
}

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map(areaKey);

/**
 * The map areas a mission's goal names, as `areaKey`s (whole words, plural or not): the mission was sent to test
 * them, so the diversity brake never pushes it out of them. "Try to break filtering on the task list" → `task`.
 */
export function missionAreas(goal: string, areas: Iterable<string>): Set<string> {
  const text = ` ${words(goal).join(' ')} `;
  const out = new Set<string>();
  for (const a of areas) {
    const k = words(a).join(' ');
    if (k && text.includes(` ${k} `)) out.add(areaKey(a));
  }
  return out;
}

/**
 * The braked area (largest share above the limit), if the agent has enough steps to judge. `over` holds `areaKey`s.
 * Exempt areas (a mission's target) count toward the total but are never braked.
 */
export function brakeOf(
  areaSteps: Map<string, number>,
  cfg: FrontierConfig,
  exempt: ReadonlySet<string> = new Set(),
): { area: string; share: number; over: Set<string> } | null {
  const merged = mergeAreas(areaSteps);
  const total = [...merged.values()].reduce((a, b) => a + b, 0);
  if (total < cfg.brake_min_steps) return null;
  const over = [...merged.entries()]
    .filter(([area]) => !exempt.has(areaKey(area)))
    .map(([area, n]) => ({ area, share: n / total }))
    .filter((x) => x.share > cfg.brake_share)
    .sort((a, b) => b.share - a.share || a.area.localeCompare(b.area));
  return over.length > 0 ? { area: over[0]!.area, share: over[0]!.share, over: new Set(over.map((x) => areaKey(x.area))) } : null;
}

const byScore = (a: FrontierTarget, b: FrontierTarget) => b.score - a.score || (a.target_id < b.target_id ? -1 : 1);

/** The shortlist: claims and the brake as hard limits, then the top scores plus score-weighted random slots. */
export function shortlist(input: FrontierInput): FrontierResult {
  const all = scoreOpenExits(input);
  let pool = all.filter((t) => !input.claimed_targets.has(t.target_id));
  const brake = brakeOf(input.area_steps, input.cfg, input.brake_exempt);
  if (brake) {
    const other = pool.filter((t) => !brake.over.has(areaKey(t.area)));
    // When every open exit is in a braked area there is nothing else to send the agent to: keep them.
    if (other.length > 0) pool = other;
  }
  pool.sort(byScore);
  const perScreen = new Map<string, number>();
  const chosen: FrontierTarget[] = [];
  const rest: FrontierTarget[] = [];
  for (const t of pool) {
    const n = perScreen.get(t.screen_id) ?? 0;
    if (chosen.length < input.cfg.limit && n < input.cfg.per_screen) {
      chosen.push(t);
      perScreen.set(t.screen_id, n + 1);
    } else rest.push(t);
  }
  // Random share: each slot is replaced, with probability random_share, by a score-weighted draw from the rest.
  for (let i = 0; i < chosen.length && rest.length > 0; i++) {
    if (input.rng() >= input.cfg.random_share) continue;
    const weights = rest.map((t) => Math.max(0.05, t.score));
    let r = input.rng() * weights.reduce((a, b) => a + b, 0);
    let k = 0;
    while (k < rest.length - 1 && r >= weights[k]!) r -= weights[k++]!;
    const [drawn] = rest.splice(k, 1);
    chosen[i] = { ...drawn!, random: true, reason: `${drawn!.reason}; random draw` };
  }
  return { targets: chosen, brake: brake ? { area: brake.area, share: brake.share } : null, open_exits: all.length };
}

/** Deterministic PRNG (mulberry32) seeded from a string. */
export function seededRng(seed: string): () => number {
  let h = 1779033703;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
