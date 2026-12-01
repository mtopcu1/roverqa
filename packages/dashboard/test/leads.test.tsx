// @vitest-environment happy-dom
// The Leads inbox: its view helpers (status path, contrast gauge, measured vs limit, the old /warnings link), the
// fixture adapter's listLeads / leadAction / getNavCounts, and the page: chips, grouped rows, the detail, the sidebar
// counts and the redirect from Unusual behaviour.
import { Lead } from '@roverqa/shared';
import sample from '@roverqa/shared/fixtures/engine/lead.json';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../src/App.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import {
  confidenceLevel,
  contrastView,
  gaugePos,
  groupActions,
  limitView,
  reasonText,
  statusPath,
  warningsRedirect,
} from '../src/data/leads-view.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = 'prj_taskboard';
const lead = (over: Record<string, unknown> = {}) => Lead.parse({ ...sample, ...over });
const ruleset = (rule: string, value: number, unit: string | null) => ({ layer: 'ruleset', rule_id: rule, limit: { value, unit } });

describe('leads view', () => {
  it('status path: new → at verification → confirmed, or not confirmed; dismissed goes straight from new', () => {
    expect(statusPath('new').map((s) => `${s.key}:${s.state}`)).toEqual(['new:current', 'at_verification:pending', 'confirmed:pending']);
    expect(statusPath('at_verification').map((s) => s.state)).toEqual(['done', 'current', 'pending']);
    expect(statusPath('not_confirmed').map((s) => `${s.key}:${s.state}`)).toEqual([
      'new:done',
      'at_verification:done',
      'not_confirmed:current',
    ]);
    expect(statusPath('dismissed').map((s) => s.key)).toEqual(['new', 'dismissed']);
  });

  it('a contrast rule shows the ratio against its limit, worked out from the colours when no ratio is sent', () => {
    const measured = lead({
      kind: 'suspect',
      oracle: ruleset('wcag-text-contrast', 4.5, ':1'),
      observed: { effect: 'grey on white', measurement: { metric: 'contrast_ratio', value: 2.9, unit: ':1', colors: null } },
    });
    expect(contrastView(measured)).toMatchObject({ ratio: 2.9, limit: 4.5, passes: false, foreground: null });
    const fromColours = lead({
      kind: 'suspect',
      oracle: ruleset('wcag-text-contrast', 4.5, ':1'),
      observed: {
        effect: 'black on white',
        measurement: { metric: 'text_colours', value: null, unit: null, colors: { foreground: '#000000', background: '#ffffff' } },
      },
    });
    const c = contrastView(fromColours);
    expect(c?.ratio).toBeCloseTo(21, 5);
    expect(c).toMatchObject({ passes: true, foreground: '#000000', background: '#ffffff' });
    expect(gaugePos(1)).toBe(0);
    expect(gaugePos(21)).toBeCloseTo(1, 5);
    expect(gaugePos(4.5)).toBeGreaterThan(gaugePos(3));
  });

  it('any other rule shows the value against the limit; a lead with no limit shows the value alone', () => {
    const slow = lead({
      kind: 'suspect',
      oracle: ruleset('response-time', 1000, 'ms'),
      observed: { effect: 'slow', measurement: { metric: 'response_ms', value: 4200, unit: 'ms' } },
    });
    expect(contrastView(slow)).toBeNull();
    expect(limitView(slow)).toMatchObject({ metric: 'response ms', value: '4200', limit: '1000 ms', bar: { value: 4200, limit: 1000 } });
    const own = lead();
    expect(limitView(own)?.limit ?? null).toBeNull();
    expect(limitView(own)?.bar ?? null).toBeNull();
  });

  it('old /warnings links open the app-vs-itself layer with the matching status', () => {
    expect(warningsRedirect('')).toBe('/leads?layer=app_vs_itself');
    expect(warningsRedirect('?status=promoted')).toBe('/leads?layer=app_vs_itself&status=at_verification');
    expect(warningsRedirect('?status=dismissed')).toBe('/leads?layer=app_vs_itself&status=dismissed');
  });

  it('actions per status, confidence words and reasons', () => {
    expect(groupActions({ status: 'new' })).toEqual({ verify: true, dismiss: true });
    expect(groupActions({ status: 'dismissed' })).toEqual({ verify: true, dismiss: false });
    expect(groupActions({ status: 'confirmed' })).toEqual({ verify: false, dismiss: false });
    expect([0.9, 0.6, 0.2].map(confidenceLevel)).toEqual(['High', 'Medium', 'Low']);
    expect(reasonText('identity_match:0.82')).toBe('identity match (0.82)');
  });
});

describe('fixture leads', () => {
  const make = () => createFixtureApi(loadBundle(), { speed: 0, queueDemo: false });

  it('serves every layer, groups a lead seen twice, and counts per chip', async () => {
    const api = make();
    const inbox = await api.call('listLeads', { params: { project_id: P }, query: { status: 'new', sort: 'newest' } });
    expect(new Set(inbox.groups.map((g) => g.layer))).toEqual(new Set(['ruleset', 'app_vs_itself', 'intuition']));
    expect(inbox.groups.filter((g) => g.observations > 1).length).toBeGreaterThanOrEqual(2);
    expect(inbox.counts.status.new).toBe(inbox.groups.length);
    expect(inbox.counts.status).toMatchObject({ at_verification: 1, confirmed: 1, dismissed: 1 });
    expect(inbox.disable_rule.available).toBe(false);
    const rules = await api.call('listLeads', { params: { project_id: P }, query: { status: 'new', layer: 'ruleset', sort: 'severity' } });
    expect(rules.groups.every((g) => g.layer === 'ruleset')).toBe(true);
  });

  it('dismissing a group lowers the new count in the sidebar; sending one moves it to verification', async () => {
    const api = make();
    const before = await api.call('getNavCounts', { params: { project_id: P } });
    const inbox = await api.call('listLeads', { params: { project_id: P }, query: { status: 'new', sort: 'newest' } });
    const [first, second] = inbox.groups;
    await api.call('leadAction', { params: { project_id: P }, body: { action: 'dismiss', lead_ids: first!.items.map((i) => i.lead_id) } });
    const sent = await api.call('leadAction', {
      params: { project_id: P },
      body: { action: 'promote', lead_ids: [second!.items[0]!.lead_id] },
    });
    expect(sent.items[0]?.status).toBe('at_verification');
    const after = await api.call('getNavCounts', { params: { project_id: P } });
    expect(after.leads_new).toBe(before.leads_new - 2 + (second!.observations > 1 ? 1 : 0));
    expect(before.findings_open).toBeGreaterThan(0);
    await expect(
      api.call('leadAction', { params: { project_id: P }, body: { action: 'dismiss', lead_ids: [sent.items[0]!.lead_id] } }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe('Leads page', () => {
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
  const settle = async (n = 12) => {
    for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  };
  async function renderApp(path: string) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(routes, { initialEntries: [path] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={createFixtureApi(loadBundle(), { speed: 0, queueDemo: false })}>
            <RouterProvider router={router} />
          </ApiProvider>
        </QueryClientProvider>,
      );
    });
    await settle();
    return router;
  }
  const $ = (sel: string) => host.querySelector(sel);
  const $$ = (sel: string) => [...host.querySelectorAll(sel)];

  it('sits above Findings in the sidebar, both with a count', async () => {
    await renderApp('/leads');
    const items = $$('nav[aria-label="Main"] a').map((a) => a.getAttribute('href'));
    expect(items.indexOf('/leads')).toBe(items.indexOf('/findings') - 1);
    expect(Number($('[data-testid="nav-count-leads"]')?.firstChild?.textContent)).toBeGreaterThan(0);
    expect(Number($('[data-testid="nav-count-findings"]')?.firstChild?.textContent)).toBeGreaterThan(0);
    expect($('main h1')?.textContent).toBe('Leads');
  });

  it('shows grouped rows and the selected lead in full; a contrast lead has the gauge and swatches', async () => {
    await renderApp('/leads?layer=ruleset');
    expect($$('[data-testid="lead-row"]').every((r) => r.getAttribute('data-layer') === 'ruleset')).toBe(true);
    expect($('[data-testid="lead-observations-count"]')?.textContent).toContain('2 observations');
    expect($('[data-testid="status-path"] [aria-current="step"]')?.textContent).toBe('New');
    expect($('[data-testid="contrast-gauge"]')).not.toBeNull();
    expect($$('[data-testid="swatch"]').length).toBe(2);
    expect($('[data-testid="confidence"]')).not.toBeNull();
    const toggle = $('[data-testid="disable-rule"]') as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('role')).toBe('switch');
  });

  it('Dismiss takes the group out of New', async () => {
    await renderApp('/leads');
    const rows = $$('[data-testid="lead-row"]').length;
    await act(async () => ($('[data-testid="lead-dismiss"]') as HTMLButtonElement).click());
    await settle();
    expect($$('[data-testid="lead-row"]').length).toBe(rows - 1);
  });

  it('/warnings redirects to the app-vs-itself layer of Leads', async () => {
    const router = await renderApp('/warnings?status=dismissed');
    expect(router.state.location.pathname).toBe('/leads');
    expect(router.state.location.search).toBe('?layer=app_vs_itself&status=dismissed');
    expect($('[data-testid="lead-dismissal"]')).not.toBeNull();
  });
});
