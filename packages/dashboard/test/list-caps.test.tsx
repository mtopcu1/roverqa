// @vitest-environment happy-dom
// Long lists say how much of the list is shown and load the rest on request, and a link to a finding that isn't in
// the loaded page still opens that finding.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { type Finding, FixtureBundle, FixtureFiles, type Run } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as derive from '../src/data/derive.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { FindingsPage } from '../src/pages/Findings.js';
import { Runs } from '../src/pages/Runs.js';

// Every findings row calls reproBadge once per render: counting the calls counts the row renders.
vi.mock('../src/data/derive.js', async (load) => {
  const m = await load<typeof import('../src/data/derive.js')>();
  return { ...m, reproBadge: vi.fn(m.reproBadge) };
});
const rowRenders = vi.mocked(derive.reproBadge);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom gives import.meta.url no file path, so read the sample dataset from the package directory. Parsed once:
// createFixtureApi copies it, so tests can't change it.
const bundle = FixtureBundle.parse(
  Object.fromEntries(
    Object.keys(FixtureFiles).map((k) => [
      k,
      JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
    ]),
  ),
);

/** The sample dataset with `findings` findings and `runs` runs (copies of the first one, older each). */
function bigApi(findings: number, runs: number) {
  const f0 = bundle.findings[0] as Finding;
  const r0 = bundle.runs[0] as Run;
  const at = (i: number) => new Date(Date.parse('2026-01-01T00:00:00Z') - i * 60_000).toISOString();
  const extraFindings: Finding[] = [];
  for (let i = bundle.findings.length; i < findings; i++)
    extraFindings.push({
      ...f0,
      id: `fnd_x${String(i).padStart(7, '0')}`,
      title: `Copy ${i}`,
      status: 'rejected',
      reported_at: at(i),
      updated_at: at(i),
    });
  const extraRuns: Run[] = [];
  for (let i = bundle.runs.length; i < runs; i++)
    extraRuns.push({ ...r0, id: `run_x${String(i).padStart(7, '0')}`, created_at: at(i), status: 'completed' });
  return createFixtureApi(
    { ...bundle, findings: [...bundle.findings, ...extraFindings], runs: [...bundle.runs, ...extraRuns] },
    { speed: 1 },
  );
}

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

/**
 * Let queries and renders run until `done` holds, then a few more turns so nothing is still in flight. Waits on the
 * result, not on a fixed number of turns: a slow runner gets more turns, a fast one returns early.
 */
async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 300 && !done(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  if (!done()) throw new Error(`timed out waiting for ${what}`);
  for (let i = 0; i < 3; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

async function render(api: ReturnType<typeof bigApi>, path: string, routes: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>{routes}</Routes>
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
}

const loadMore = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Load more');

describe('Findings', () => {
  const routes = (
    <>
      <Route path="/findings" element={<FindingsPage />} />
      <Route path="/findings/:findingId" element={<FindingsPage />} />
    </>
  );
  const rows = () => host.querySelectorAll('.finding-row').length;
  const detail = () => host.querySelector('[data-testid="finding-detail"]')?.textContent ?? '';

  it('says how many are shown and loads the rest', async () => {
    const api = bigApi(600, 3);
    const { total } = (await api.call('listFindings', { params: { project_id: 'prj_taskboard' }, query: { limit: 1 } })).page;
    expect(total).toBeGreaterThan(500);
    await render(api, '/findings', routes);
    await until(() => rows() === 500 && detail() !== '', 'the first page and the selected finding');
    expect(host.textContent).toContain(`Showing 500 of ${total} findings`);
    await act(async () => loadMore()!.click());
    await until(() => rows() === total, 'the second page');
    expect(loadMore()).toBeUndefined();
  });

  it('renders a row again only when it changes', async () => {
    // The page re-renders whenever one of its queries settles (agents, steps, map, pipeline, the selected finding).
    // Re-rendering all 500 rows each time made a long list slow to open and to page through.
    const api = bigApi(600, 3);
    await render(api, '/findings', routes);
    await until(() => rows() === 500 && detail() !== '', 'the first page and the selected finding');
    rowRenders.mockClear();
    await act(async () => loadMore()!.click());
    await until(() => !loadMore(), 'the second page');
    expect(rows()).toBeGreaterThan(500);
    // The new rows, the selected finding's detail; the 500 loaded rows stay as they were.
    expect(rowRenders.mock.calls.length).toBeLessThan(150);
  });

  it('opens a linked finding that is not in the loaded page', async () => {
    const api = bigApi(600, 3);
    const first = await api.call('listFindings', { params: { project_id: 'prj_taskboard' }, query: { limit: 500 } });
    const all = await api.call('listFindings', { params: { project_id: 'prj_taskboard' }, query: { limit: 500, cursor: '500' } });
    const outside = all.items.find((f) => !first.items.some((x) => x.id === f.id))!;
    await render(api, `/findings/${outside.id}`, routes);
    await until(() => rows() === 500 && detail().includes(outside.title), 'the linked finding');
  });
});

describe('Runs', () => {
  it('says how many are shown and loads the rest', async () => {
    await render(bigApi(6, 250), '/runs', <Route path="/runs" element={<Runs />} />);
    await until(() => /Showing 200 of 250/.test(host.textContent ?? ''), 'the first page');
    await act(async () => loadMore()!.click());
    const runRows = () => host.querySelectorAll('[data-testid="runs-table"] tbody tr.clickable').length;
    await until(() => runRows() === 250, 'the second page');
    expect(loadMore()).toBeUndefined();
  });
});
