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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { FindingsPage } from '../src/pages/Findings.js';
import { Runs } from '../src/pages/Runs.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom gives import.meta.url no file path, so read the sample dataset from the package directory.
const loadBundle = () =>
  FixtureBundle.parse(
    Object.fromEntries(
      Object.keys(FixtureFiles).map((k) => [
        k,
        JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
      ]),
    ),
  );

/** The sample dataset with `findings` findings and `runs` runs (copies of the first one, older each). */
function bigApi(findings: number, runs: number) {
  const b = loadBundle();
  const f0 = b.findings[0] as Finding;
  const r0 = b.runs[0] as Run;
  const at = (i: number) => new Date(Date.parse('2026-01-01T00:00:00Z') - i * 60_000).toISOString();
  for (let i = b.findings.length; i < findings; i++)
    b.findings.push({
      ...structuredClone(f0),
      id: `fnd_x${String(i).padStart(7, '0')}`,
      title: `Copy ${i}`,
      status: 'rejected',
      reported_at: at(i),
      updated_at: at(i),
    });
  for (let i = b.runs.length; i < runs; i++)
    b.runs.push({ ...structuredClone(r0), id: `run_x${String(i).padStart(7, '0')}`, created_at: at(i), status: 'completed' });
  return createFixtureApi(b, { speed: 1 });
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

const settle = async (n = 15) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};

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
  await settle();
}

const loadMore = () => [...host.querySelectorAll('button')].find((b) => b.textContent === 'Load more');

describe('Findings', () => {
  const routes = (
    <>
      <Route path="/findings" element={<FindingsPage />} />
      <Route path="/findings/:findingId" element={<FindingsPage />} />
    </>
  );

  it('says how many are shown and loads the rest', async () => {
    const api = bigApi(600, 3);
    await render(api, '/findings', routes);
    const { total } = (await api.call('listFindings', { params: { project_id: 'prj_taskboard' }, query: { limit: 1 } })).page;
    expect(total).toBeGreaterThan(500);
    expect(host.textContent).toContain(`Showing 500 of ${total} findings`);
    expect(host.querySelectorAll('.finding-row')).toHaveLength(500);
    await act(async () => loadMore()!.click());
    await settle();
    expect(host.querySelectorAll('.finding-row')).toHaveLength(total!);
    expect(loadMore()).toBeUndefined();
  });

  it('opens a linked finding that is not in the loaded page', async () => {
    const api = bigApi(600, 3);
    const first = await api.call('listFindings', { params: { project_id: 'prj_taskboard' }, query: { limit: 500 } });
    const all = await api.call('listFindings', { params: { project_id: 'prj_taskboard' }, query: { limit: 500, cursor: '500' } });
    const outside = all.items.find((f) => !first.items.some((x) => x.id === f.id))!;
    await render(api, `/findings/${outside.id}`, routes);
    expect(host.querySelector('.finding-detail, [data-testid="finding-detail"]')?.textContent ?? host.textContent).toContain(outside.title);
  });
});

describe('Runs', () => {
  it('says how many are shown and loads the rest', async () => {
    await render(bigApi(6, 250), '/runs', <Route path="/runs" element={<Runs />} />);
    expect(host.textContent).toMatch(/Showing 200 of 250/);
    await act(async () => loadMore()!.click());
    await settle();
    expect(host.querySelectorAll('[data-testid="runs-table"] tbody tr.clickable')).toHaveLength(250);
    expect(loadMore()).toBeUndefined();
  });
});
