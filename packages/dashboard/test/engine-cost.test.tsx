// @vitest-environment happy-dom
// The Overview's Engine cost card: its view helpers (each part's total and share per confirmed bug, the layer bars),
// the fixture getEngineCost, and the card on the Overview with the wording of where each part runs.
import type { EngineCost } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../src/App.js';
import { costLines, layerBars } from '../src/data/engine-cost-view.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = 'prj_taskboard';
const cost = (over: Partial<EngineCost> = {}): EngineCost => ({
  from: '2026-11-24T10:00:00.000Z',
  to: '2026-12-01T10:00:00.000Z',
  confirmed_bugs: 4,
  api: { cost_usd: 1.2, calls: 30, per_confirmed_usd: 0.3 },
  brain: { tokens: 480_000, per_confirmed_tokens: 120_000 },
  perception: { cpu_ms: 600_000, per_confirmed_ms: 150_000 },
  perception_reason: null,
  leads_by_layer: { ruleset: 6, app_vs_itself: 3, intuition: 0 },
  ...over,
});

describe('engine cost view', () => {
  it('one line per part: where it runs, per confirmed bug, total', () => {
    expect(costLines(cost())).toEqual([
      { label: 'Vision', where: 'through the configured API', perBug: '$0.30 per confirmed bug', total: '$1.20 · 30 paid calls' },
      { label: 'Perception', where: 'locally on CPU', perBug: '3 min per confirmed bug', total: '10 min CPU' },
      { label: 'Brain', where: 'on your Claude plan', perBug: '120k tokens per confirmed bug', total: '480k tokens' },
    ]);
  });

  it('no bug confirmed yet; perception not reported says why; short CPU times in seconds', () => {
    const none = costLines(
      cost({
        confirmed_bugs: 0,
        api: { cost_usd: 0, calls: 1, per_confirmed_usd: null },
        brain: { tokens: 0, per_confirmed_tokens: null },
        perception: null,
        perception_reason: "The engine doesn't report its CPU time (it doesn't offer the usage capability).",
      }),
    );
    expect(none.map((l) => l.perBug)).toEqual([
      'no bug confirmed yet',
      "The engine doesn't report its CPU time (it doesn't offer the usage capability).",
      'no bug confirmed yet',
    ]);
    expect(none[0]?.total).toBe('$0.00 · 1 paid call');
    expect(none[1]?.total).toBe('—');
    expect(costLines(cost({ perception: { cpu_ms: 4200, per_confirmed_ms: 1050 } }))[1]).toMatchObject({
      perBug: '1.1 s per confirmed bug',
      total: '4.2 s CPU',
    });
  });

  it('layer bars are relative to the busiest layer; all zero stays zero', () => {
    expect(layerBars(cost())).toEqual([
      { layer: 'ruleset', n: 6, pct: 100 },
      { layer: 'app_vs_itself', n: 3, pct: 50 },
      { layer: 'intuition', n: 0, pct: 0 },
    ]);
    expect(layerBars(cost({ leads_by_layer: { ruleset: 0, app_vs_itself: 0, intuition: 0 } })).map((b) => b.pct)).toEqual([0, 0, 0]);
  });
});

describe('fixture getEngineCost', () => {
  it('counts the fixture week: confirmed bugs, paid vision calls, brain tokens and leads per layer', async () => {
    const api = createFixtureApi(loadBundle(), { speed: 0, queueDemo: false });
    const c = await api.call('getEngineCost', { params: { project_id: P }, query: { days: 7 } });
    expect(c.confirmed_bugs).toBeGreaterThan(0);
    expect(c.perception?.cpu_ms).toBe(7 * 14 * 60_000);
    expect(c.leads_by_layer.ruleset + c.leads_by_layer.app_vs_itself + c.leads_by_layer.intuition).toBeGreaterThan(0);
    const one = await api.call('getEngineCost', { params: { project_id: P }, query: { days: 1 } });
    expect(one.perception?.cpu_ms).toBe(14 * 60_000);
    expect(one.brain.tokens).toBeLessThanOrEqual(c.brain.tokens);
  });
});

describe('Overview engine cost card', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows each part with where it runs, and the leads per layer with a link to Leads', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(routes, { initialEntries: ['/'] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={createFixtureApi(loadBundle(), { speed: 0, queueDemo: false })}>
            <RouterProvider router={router} />
          </ApiProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 15; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    const card = host.querySelector('[data-testid="engine-cost"]');
    expect(card?.querySelector('h2')?.textContent).toMatch(/^Engine cost · last 7 days\d+ confirmed bugs?$/);
    const text = card?.textContent ?? '';
    expect(text).toContain('Vision through the configured API');
    expect(text).toContain('Perception locally on CPU');
    expect(text).toContain('Brain on your Claude plan');
    expect(text).toMatch(/per confirmed bug/);
    expect([...(card?.querySelectorAll('.cost-layer') ?? [])].map((r) => r.firstChild?.textContent)).toEqual([
      'Ruleset',
      'App vs itself',
      'Intuition',
    ]);
    expect(card?.querySelector('a[href="/leads"]')?.textContent).toBe('open Leads');
  });
});
