// Simulated exploration over a synthetic app graph (no browser): an agent steered by the frontier shortlist vs a
// random clicker, same step budget. A route replay costs one step per hop, like `route_to` does in a real run.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FRONTIER,
  elementKey,
  type FrontierElement,
  type FrontierInput,
  type FrontierScreen,
  seededRng,
  shortlist,
} from '../src/steering/frontier.js';

interface SimElement {
  label: string;
  type: string;
  confidence: 'high' | 'medium' | 'low';
  /** Screen it leads to; null = changes nothing or something in place. */
  to: string | null;
}
interface SimScreen {
  id: string;
  area: string;
  elements: SimElement[];
}

/**
 * A typical admin app: a nav bar on top-level pages, per area a list, a detail with tabs and a sub-page, and
 * dialogs. Most controls don't navigate (sort, filter, inputs, toggles), which is what wastes a random clicker's
 * steps.
 */
function appGraph(areas = 7): Map<string, SimScreen> {
  const g = new Map<string, SimScreen>();
  const names = ['tasks', 'board', 'projects', 'members', 'reports', 'settings', 'search', 'labels', 'billing'].slice(0, areas);
  const nav: SimElement[] = names.map((a) => ({ label: a, type: 'link', confidence: 'high', to: `${a}/list` }));
  const inert = (n: number, prefix: string): SimElement[] =>
    Array.from({ length: n }, (_, i) => ({
      label: `${prefix} ${String.fromCharCode(97 + i)}`,
      type: i % 2 ? 'toggle' : 'button',
      confidence: i % 3 === 0 ? 'medium' : 'high',
      to: null,
    }));
  g.set('home', { id: 'home', area: 'home', elements: [...nav, ...inert(4, 'widget')] });
  for (const a of names) {
    const s = (id: string, elements: SimElement[]) => g.set(`${a}/${id}`, { id: `${a}/${id}`, area: a, elements });
    s('list', [
      ...nav,
      { label: 'New', type: 'button', confidence: 'high', to: `${a}/new` },
      { label: 'Open row', type: 'row', confidence: 'medium', to: `${a}/detail` },
      { label: 'Next page', type: 'link', confidence: 'medium', to: `${a}/list-p2` },
      ...inert(5, 'filter'),
    ]);
    s('list-p2', [...nav, { label: 'Previous page', type: 'link', confidence: 'high', to: `${a}/list` }, ...inert(3, 'sort')]);
    s('new', [{ label: 'Cancel', type: 'button', confidence: 'high', to: `${a}/list` }, ...inert(4, 'field')]);
    s('detail', [
      { label: 'Back', type: 'button', confidence: 'high', to: `${a}/list` },
      { label: 'Edit', type: 'button', confidence: 'high', to: `${a}/edit` },
      { label: 'Delete', type: 'button', confidence: 'high', to: `${a}/delete` },
      { label: 'History', type: 'tab', confidence: 'medium', to: `${a}/history` },
      ...inert(4, 'chip'),
    ]);
    s('edit', [{ label: 'Cancel', type: 'button', confidence: 'high', to: `${a}/detail` }, ...inert(5, 'input')]);
    s('delete', [{ label: 'Keep', type: 'button', confidence: 'high', to: `${a}/detail` }, ...inert(1, 'confirm text')]);
    s('history', [
      { label: 'Details', type: 'tab', confidence: 'high', to: `${a}/detail` },
      { label: 'Show entry', type: 'link', confidence: 'low', to: `${a}/entry` },
      ...inert(3, 'range'),
    ]);
    s('entry', [{ label: 'Close', type: 'button', confidence: 'high', to: `${a}/history` }, ...inert(2, 'copy')]);
  }
  return g;
}

interface Memory {
  visits: Map<string, number>;
  tried: Map<string, 'exit' | 'local' | 'inert'>;
  edges: Map<string, Set<string>>;
  areaSteps: Map<string, number>;
  /** screen#key → screen it led to. */
  exitTo: Map<string, string>;
}

function bfs(m: Memory, from: string): Map<string, { d: number; prev: string | null }> {
  const out = new Map([[from, { d: 0, prev: null as string | null }]]);
  const q = [from];
  while (q.length) {
    const cur = q.shift()!;
    for (const n of m.edges.get(cur) ?? []) {
      if (out.has(n)) continue;
      out.set(n, { d: out.get(cur)!.d + 1, prev: cur });
      q.push(n);
    }
  }
  return out;
}

/** Run one explorer for `budget` steps; returns the share of the app's screens it reached. */
function explore(g: Map<string, SimScreen>, budget: number, steer: boolean, seed: string) {
  const rng = seededRng(seed);
  const m: Memory = { visits: new Map(), tried: new Map(), edges: new Map(), areaSteps: new Map(), exitTo: new Map() };
  let at = 'home';
  let steps = 0;
  let shortlists = 0;
  const arrive = (id: string) => {
    at = id;
    m.visits.set(id, (m.visits.get(id) ?? 0) + 1);
  };
  const step = () => {
    steps++;
    const a = g.get(at)!.area;
    m.areaSteps.set(a, (m.areaSteps.get(a) ?? 0) + 1);
  };
  const tryElement = (e: SimElement) => {
    const key = `${at}#${elementKey({ ...e, region: 'main' })}`;
    m.tried.set(key, e.to ? 'exit' : 'inert');
    step();
    if (e.to) {
      m.edges.set(at, new Set([...(m.edges.get(at) ?? []), e.to]));
      m.exitTo.set(key, e.to);
      arrive(e.to);
    }
  };
  arrive('home');
  while (steps < budget) {
    const here = g.get(at)!;
    if (!steer) {
      tryElement(here.elements[Math.floor(rng() * here.elements.length)]!);
      continue;
    }
    const screens: FrontierScreen[] = [...m.visits.entries()].map(([id, visits]) => ({
      id,
      name: id,
      area: g.get(id)!.area,
      visits,
      has_unseen_scroll: false,
      regions_seen: [0],
      seed_only: false,
      changed_in_build: null,
    }));
    // What each control did on other screens (control computes the same from element outcomes).
    const known = new Map<string, { screen: string; outcome: 'exit' | 'local' | 'inert'; to: string | null }[]>();
    for (const [k, outcome] of m.tried) {
      const [screenId, key] = [k.slice(0, k.indexOf('#')), k.slice(k.indexOf('#') + 1)];
      known.set(key, [...(known.get(key) ?? []), { screen: screenId, outcome, to: m.exitTo.get(k) ?? null }]);
    }
    for (const list of known.values()) list.sort((a, b) => (a.outcome === 'exit' ? -1 : 0) - (b.outcome === 'exit' ? -1 : 0));
    const elements: FrontierElement[] = screens.flatMap((s) =>
      g.get(s.id)!.elements.map((e) => {
        const key = elementKey({ ...e, region: 'main' });
        const tried = m.tried.get(`${s.id}#${key}`);
        const elsewhere = known.get(key)?.find((x) => x.screen !== s.id) ?? null;
        return {
          screen_id: s.id,
          key,
          label: e.label,
          type: e.type,
          region: 'main',
          confidence: e.confidence,
          status: tried ?? 'untried',
          hover: null,
          elsewhere: elsewhere ? { outcome: elsewhere.outcome, to: elsewhere.to } : null,
        };
      }),
    );
    const paths = bfs(m, at);
    const input: FrontierInput = {
      screens,
      elements,
      current_screen_id: at,
      distance: new Map([...paths.entries()].map(([k, v]) => [k, v.d])),
      claimed_targets: new Set(),
      claimed_areas: new Set(),
      persona_text: '',
      build_id: null,
      area_steps: m.areaSteps,
      cfg: { ...DEFAULT_FRONTIER },
      rng: seededRng(`${seed}:${shortlists++}`),
    };
    const pick = shortlist(input).targets[0];
    if (!pick) {
      tryElement(here.elements[Math.floor(rng() * here.elements.length)]!);
      continue;
    }
    if (pick.screen_id !== at) {
      // route_to: replay the known path, one step per hop; unknown path → restart at the start screen first.
      let route = paths.get(pick.screen_id);
      if (!route) {
        step();
        arrive('home');
        route = bfs(m, 'home').get(pick.screen_id);
      }
      const hops: string[] = [];
      for (let s: string | null = pick.screen_id; s && s !== at; s = bfs(m, at).get(s)?.prev ?? null) hops.unshift(s);
      for (const h of hops) {
        if (steps >= budget) break;
        step();
        arrive(h);
      }
      if (at !== pick.screen_id) continue;
    }
    if (steps >= budget) break;
    const e = here.id === at ? here.elements : g.get(at)!.elements;
    tryElement(e.find((x) => elementKey({ ...x, region: 'main' }) === pick.element_key)!);
  }
  const largest = Math.max(...m.areaSteps.values()) / steps;
  return { coverage: m.visits.size / g.size, largest };
}

describe('simulated exploration (no browser)', () => {
  it('steering reaches >= 60% of the app in N steps; a random clicker reaches less', () => {
    const g = appGraph();
    const N = 150;
    const seeds = Array.from({ length: 10 }, (_, i) => `s${i}`);
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const steered = seeds.map((s) => explore(g, N, true, s));
    const random = seeds.map((s) => explore(g, N, false, s));
    const result = {
      nodes: g.size,
      steps: N,
      steered_coverage: mean(steered.map((r) => r.coverage)),
      random_coverage: mean(random.map((r) => r.coverage)),
      steered_largest_area: mean(steered.map((r) => r.largest)),
      random_largest_area: mean(random.map((r) => r.largest)),
    };
    console.log(`steering simulation: ${JSON.stringify(result)} per-seed ${steered.map((r) => r.coverage.toFixed(2))}`);
    expect(result.steered_coverage).toBeGreaterThanOrEqual(0.6);
    expect(result.random_coverage).toBeLessThan(result.steered_coverage);
    expect(Math.min(...steered.map((r) => r.coverage))).toBeGreaterThan(Math.max(...random.map((r) => r.coverage)));
    // The diversity brake keeps every steered run's largest area at or near 25% of its steps.
    expect(Math.max(...steered.map((r) => r.largest))).toBeLessThan(0.3);
  });
});
