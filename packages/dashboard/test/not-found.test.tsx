// @vitest-environment happy-dom
// A link to a finding or run that doesn't exist says so, with a way back, instead of showing another one.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles } from '@roverqa/shared';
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

async function render(path: string, routes: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={createFixtureApi(loadBundle(), { speed: 1 })}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>{routes}</Routes>
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 15; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

describe('a link to something that does not exist', () => {
  it('says the finding was not found and links back to all findings', async () => {
    await render(
      '/findings/fnd_doesnotexist',
      <>
        <Route path="/findings" element={<FindingsPage />} />
        <Route path="/findings/:findingId" element={<FindingsPage />} />
      </>,
    );
    expect(host.textContent).toContain('Finding not found');
    expect(host.querySelector('a[href="/findings"]')?.textContent).toMatch(/All findings/);
    expect(host.querySelector('.finding-row.selected')).toBeNull();
  });

  it('says the run was not found and links back to all runs', async () => {
    await render('/runs/run_doesnotexist', <Route path="/runs/:runId" element={<Runs />} />);
    expect(host.textContent).toContain('Run not found');
    expect(host.textContent).not.toContain('Session replay');
    expect(host.querySelector('a[href="/runs"]')?.textContent).toMatch(/All runs/);
  });
});
