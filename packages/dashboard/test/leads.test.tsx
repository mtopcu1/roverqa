// @vitest-environment happy-dom
// The Leads page: its view helpers (the filter, which of Check and Dismiss apply), the fixture adapter's listLeads /
// leadAction / getNavCounts, and the page: one list of leads as sent, the filter chips, Check and Dismiss with a
// refusal shown in place, the finding link, the leads kept read only, the sidebar counts and the redirect from
// Unusual behaviour.
import type { SentLead } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { routes } from '../src/App.js';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { sampleLeads } from '../src/data/fixture-leads.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { LEAD_FILTERS, leadActions, leadFilter, shownLeads, WARNINGS_HREF } from '../src/data/leads-view.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = 'prj_taskboard';
const HELD = 'led_run1a1x021';
const OPEN = 'led_run1a1x011';
const CHECKING = 'led_run1a1x061';
const REPRODUCED = 'led_run1a1x041';
const CLOSED = 'led_run1a1x051';
const FROM_BEFORE = 'led_run1a1x071';
const make = () => createFixtureApi(loadBundle(), { speed: 0, queueDemo: false });

describe('leads view', () => {
  const leads = sampleLeads(Date.parse('2026-12-01T10:00:00.000Z'));
  const ids = (list: SentLead[]) => list.map((l) => l.lead_id);

  it('the filter comes from the URL: All unless it names Open or Warnings', () => {
    expect(LEAD_FILTERS.map((f) => leadFilter(f))).toEqual(['all', 'open', 'warnings']);
    expect([null, '', 'dismissed'].map(leadFilter)).toEqual(['all', 'all', 'all']);
  });

  it('All shows every lead as sent, Open the open ones, Warnings the ones their checker held back', () => {
    expect(shownLeads(leads, 'all')).toEqual(leads);
    expect(shownLeads(leads, 'open').every((l) => l.status === 'open')).toBe(true);
    expect(ids(shownLeads(leads, 'open'))).toEqual([OPEN, HELD, 'led_run1a1x031']);
    expect(ids(shownLeads(leads, 'warnings'))).toEqual([HELD, 'led_run1a1x031']);
  });

  it('Check and Dismiss show only where they can apply', () => {
    const can = (status: SentLead['status'], over: { held?: boolean; read_only?: boolean } = {}) =>
      leadActions({ status, gate: { held: over.held ?? false, reason: null }, read_only: over.read_only ?? false });
    expect(can('open')).toEqual({ check: true, dismiss: true });
    for (const status of ['reproduced', 'not_reproduced', 'flaky'] as const) expect(can(status)).toEqual({ check: true, dismiss: true });
    expect(can('open', { held: true })).toEqual({ check: false, dismiss: true });
    expect(can('checking')).toEqual({ check: false, dismiss: true });
    expect(can('dismissed')).toEqual({ check: false, dismiss: false });
    expect(can('closed')).toEqual({ check: false, dismiss: false });
    expect(can('open', { read_only: true })).toEqual({ check: false, dismiss: false });
  });

  it('old /warnings links open the warnings of Leads', () => {
    expect(WARNINGS_HREF).toBe('/leads?show=warnings');
  });
});

describe('fixture leads', () => {
  const list = async (api: Api) => (await api.call('listLeads', { params: { project_id: P } })).leads;
  const act_ = (api: Api, action: 'check' | 'dismiss', lead_ids: string[]) =>
    api.call('leadAction', { params: { project_id: P }, body: { action, lead_ids } });

  it('serves the leads as sent, oldest first: a warning, a lead with its finding and one kept read only among them', async () => {
    const leads = await list(make());
    expect(leads.map((l) => l.received_at)).toEqual(leads.map((l) => l.received_at).sort());
    expect(leads.find((l) => l.lead_id === HELD)).toMatchObject({ gate: { held: true, reason: 'expectation_unknown' }, read_only: false });
    expect(leads.find((l) => l.lead_id === REPRODUCED)?.finding_id).toBe('fnd_tb0002');
    expect(leads.filter((l) => l.read_only).map((l) => l.lead_id)).toEqual([FROM_BEFORE]);
    expect(new Set(leads.map((l) => l.lead.oracle))).toEqual(new Set(['rule', 'history', 'claim']));
  });

  it('check puts a lead at its checker; a lead being checked keeps its check', async () => {
    const api = make();
    const done = await act_(api, 'check', [OPEN, CHECKING]);
    expect(done.items.map((l) => [l.lead_id, l.status])).toEqual([
      [OPEN, 'checking'],
      [CHECKING, 'checking'],
    ]);
    expect((await list(api)).find((l) => l.lead_id === OPEN)?.status).toBe('checking');
  });

  it('check on a held, closed or read only lead is refused with 409, and nothing is changed', async () => {
    const api = make();
    for (const refused of [HELD, CLOSED, FROM_BEFORE])
      await expect(act_(api, 'check', [OPEN, refused])).rejects.toMatchObject({ status: 409 });
    expect((await list(api)).find((l) => l.lead_id === OPEN)?.status).toBe('open');
    await expect(act_(api, 'dismiss', [FROM_BEFORE])).rejects.toMatchObject({ status: 409 });
    await expect(act_(api, 'check', ['led_nobody'])).rejects.toMatchObject({ status: 404 });
  });

  it('dismissing an open lead lowers the open count in the sidebar; a dismissed lead is not checked again', async () => {
    const api = make();
    const before = await api.call('getNavCounts', { params: { project_id: P } });
    expect(before.leads_new).toBe(3);
    expect(before.findings_open).toBeGreaterThan(0);
    const done = await act_(api, 'dismiss', [HELD]);
    expect(done.items[0]?.status).toBe('dismissed');
    expect((await api.call('getNavCounts', { params: { project_id: P } })).leads_new).toBe(2);
    await expect(act_(api, 'check', [HELD])).rejects.toMatchObject({ status: 409 });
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
  async function renderApp(path: string, api: Api = make()) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createMemoryRouter(routes, { initialEntries: [path] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={api}>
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
  const rows = () => $$('[data-testid="sent-lead"]');
  /** The row of the lead with this text. */
  const row = (text: string) => {
    const found = rows().find((r) => r.textContent?.includes(text));
    if (!found) throw new Error(`no lead row with "${text}"`);
    return found;
  };
  const click = async (el: Element | null | undefined) => {
    await act(async () => (el as HTMLButtonElement).click());
    await settle();
  };
  const chip = (name: string) => $$('[data-testid="lead-filters"] button').find((b) => b.textContent === name);
  const pressed = () => $$('[data-testid="lead-filters"] button[aria-pressed="true"]').map((b) => b.textContent);

  it('sits above Findings in the sidebar, both with a count', async () => {
    await renderApp('/leads');
    const items = $$('nav[aria-label="Main"] a').map((a) => a.getAttribute('href'));
    expect(items.indexOf('/leads')).toBe(items.indexOf('/findings') - 1);
    expect(Number($('[data-testid="nav-count-leads"]')?.firstChild?.textContent)).toBe(3);
    expect(Number($('[data-testid="nav-count-findings"]')?.firstChild?.textContent)).toBeGreaterThan(0);
    expect($('main h1')?.textContent).toBe('Leads');
  });

  it('is one list of every lead as sent, newest first, with who raised it', async () => {
    await renderApp('/leads');
    expect(rows().map((r) => r.getAttribute('data-status'))).toEqual([
      'closed',
      'reproduced',
      'open',
      'open',
      'open',
      'checking',
      'not_reproduced',
    ]);
    expect(pressed()).toEqual(['All']);
    expect(row('board title').textContent).toContain('History · Engine');
    expect(row('archive page is blank').textContent).toContain('Claim · Engine');
    expect(row('"Save changes"').textContent).toContain('Rule · Built-in checks');
    // No other view of the leads is left.
    expect($('[data-testid="view-chips"]')).toBeNull();
  });

  it('the chips filter: Open shows the open leads, Warnings the held ones, All every lead again', async () => {
    const router = await renderApp('/leads');
    expect($$('[data-testid="lead-filters"] button').map((b) => b.textContent)).toEqual(['All', 'Open', 'Warnings']);
    await click(chip('Open'));
    expect(router.state.location.search).toBe('?show=open');
    expect(pressed()).toEqual(['Open']);
    expect(rows().map((r) => r.getAttribute('data-status'))).toEqual(['open', 'open', 'open']);
    await click(chip('Warnings'));
    expect(router.state.location.search).toBe('?show=warnings');
    expect(rows()).toHaveLength(2);
    expect(rows().every((r) => r.querySelector('[data-testid="sent-lead-gate"]'))).toBe(true);
    await click(chip('All'));
    expect(router.state.location.search).toBe('');
    expect(rows()).toHaveLength(7);
  });

  it('a filter with nothing to show says so', async () => {
    const api = make();
    const empty: Api = {
      ...api,
      call: ((op: string, args: unknown) =>
        op === 'listLeads' ? Promise.resolve({ leads: [], waiting: [] }) : api.call(op as never, args as never)) as Api['call'],
    };
    await renderApp('/leads?show=warnings', empty);
    expect($('[data-testid="sent-leads-empty"]')?.textContent).toBe('No warnings. A warning is a lead its checker held back.');
  });

  it('Check and Dismiss show per lead only where they apply', async () => {
    await renderApp('/leads');
    const buttons = (text: string) =>
      ['lead-check', 'lead-dismiss'].filter((id) => row(text).querySelector(`[data-testid="${id}"]`)).map((id) => id.slice(5));
    expect(buttons('"Add task"')).toEqual(['check', 'dismiss']);
    expect(buttons('"Save changes"')).toEqual(['check', 'dismiss']);
    // Held back by its checker: it can be dismissed, not checked.
    expect(buttons('board title')).toEqual(['dismiss']);
    expect(buttons('"Archive" may be')).toEqual(['dismiss']);
    // Being checked already.
    expect(buttons('"Invite member"')).toEqual(['dismiss']);
    expect(buttons('"Share"')).toEqual([]);
    expect(buttons('archive page is blank')).toEqual([]);
  });

  it('Check asks for the check of that lead, and the lead shows as being checked', async () => {
    const api = make();
    const calls: unknown[] = [];
    const spy: Api = {
      ...api,
      call: ((op: string, args: unknown) => {
        if (op === 'leadAction') calls.push(args);
        return api.call(op as never, args as never);
      }) as Api['call'],
    };
    await renderApp('/leads', spy);
    await click(row('"Add task"').querySelector('[data-testid="lead-check"]'));
    expect(calls).toEqual([{ params: { project_id: P }, body: { action: 'check', lead_ids: [OPEN] } }]);
    expect(row('"Add task"').getAttribute('data-status')).toBe('checking');
    expect(row('"Add task"').textContent).toContain('Being checked');
    expect(row('"Add task"').querySelector('[data-testid="lead-check"]')).toBeNull();
  });

  it('Dismiss sets the lead aside: it leaves Open, and the sidebar counts one less', async () => {
    await renderApp('/leads?show=open');
    expect(rows()).toHaveLength(3);
    await click(row('board title').querySelector('[data-testid="lead-dismiss"]'));
    expect(rows()).toHaveLength(2);
    expect(Number($('[data-testid="nav-count-leads"]')?.firstChild?.textContent)).toBe(2);
    await click(chip('All'));
    expect(row('board title').getAttribute('data-status')).toBe('dismissed');
    expect(row('board title').querySelector('[data-testid="lead-dismiss"]')).toBeNull();
  });

  it('a request control refuses says why next to the buttons of that lead, and the lead stays as it was', async () => {
    const api = make();
    const refusing: Api = {
      ...api,
      call: ((op: string, args: unknown) =>
        op === 'leadAction'
          ? Promise.reject(new ApiRequestError(409, 'conflict', `lead ${OPEN} was closed meanwhile`))
          : api.call(op as never, args as never)) as Api['call'],
    };
    await renderApp('/leads', refusing);
    expect($$('main [role="alert"]')).toHaveLength(0);
    await click(row('"Add task"').querySelector('[data-testid="lead-check"]'));
    const alerts = $$('main [role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.textContent).toContain(`lead ${OPEN} was closed meanwhile`);
    expect(alerts[0]?.closest('[data-testid="sent-lead"]')).toBe(row('"Add task"'));
    expect(row('"Add task"').getAttribute('data-status')).toBe('open');
    expect(row('"Add task"').querySelector<HTMLButtonElement>('[data-testid="lead-check"]')?.disabled).toBe(false);
  });

  it('a lead links to its finding once it has one', async () => {
    await renderApp('/leads');
    const links = $$('[data-testid="lead-finding"]').map((a) => a.getAttribute('href'));
    expect(links).toEqual(['/findings/fnd_tb0002', '/findings/fnd_tb0003']);
    expect(row('"Save changes"').querySelector('[data-testid="lead-finding"]')?.getAttribute('href')).toBe('/findings/fnd_tb0002');
    expect(row('"Add task"').querySelector('[data-testid="lead-finding"]')).toBeNull();
  });

  it('a lead from before is marked, says it is kept read only, and has no buttons', async () => {
    await renderApp('/leads');
    expect($$('[data-testid="lead-from-before"]')).toHaveLength(1);
    const old = row('archive page is blank');
    expect(old.querySelector('[data-testid="lead-from-before"]')?.textContent).toBe('From before');
    expect(old.querySelector('[data-testid="lead-read-only"]')?.textContent).toMatch(/kept read only/);
    expect(old.querySelectorAll('button')).toHaveLength(0);
  });

  it('a lead named in the URL is marked in the list', async () => {
    await renderApp(`/leads?lead=${HELD}`);
    const current = $$('[data-testid="sent-lead"][aria-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0]).toBe(row('board title'));
  });

  it('/warnings redirects to the warnings of Leads', async () => {
    const router = await renderApp('/warnings?status=dismissed');
    expect(router.state.location.pathname).toBe('/leads');
    expect(router.state.location.search).toBe('?show=warnings');
    expect(pressed()).toEqual(['Warnings']);
    expect(rows()).toHaveLength(2);
  });
});
