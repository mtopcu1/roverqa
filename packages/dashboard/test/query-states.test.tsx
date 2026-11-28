// @vitest-environment happy-dom
// A failed request shows "Couldn't load …" with Retry, never the page's empty state ("No run yet", "All 0",
// "No agents connected"), and a pending one shows a loading status instead of an empty page.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Layout } from '../src/components/Layout.js';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { FindingsPage } from '../src/pages/Findings.js';
import { LiveFeed } from '../src/pages/LiveFeed.js';
import { MapPage } from '../src/pages/MapPage.js';
import { Overview } from '../src/pages/Overview.js';
import { Personas } from '../src/pages/Personas.js';
import { Queue } from '../src/pages/Queue.js';
import { Runs } from '../src/pages/Runs.js';
import { GitHubSection } from '../src/pages/settings/GitHub.js';
import { TargetSection } from '../src/pages/settings/Project.js';
import { Usage } from '../src/pages/Usage.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = { id: 'prj_x0000001', name: 'Sample' };

/** Every call fails with HTTP 500, except the ones listed in `ok`. `hang` calls never answer. */
function failingApi(ok: Record<string, unknown> = { listProjects: [PROJECT] }, hang = false): Api {
  return {
    mode: 'fixtures',
    call: async (op: string) => {
      if (op in ok) return ok[op];
      if (hang) return new Promise(() => {});
      throw new ApiRequestError(500, 'internal', `${op} failed with HTTP 500`);
    },
    blobUrl: () => '',
    subscribe: () => () => {},
    now: () => Date.parse('2026-11-28T12:00:00Z'),
  } as unknown as Api;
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

const settle = () => act(async () => new Promise((r) => setTimeout(r, 10)));

async function render(api: Api, page: ReactNode, path = '/') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[path]}>{page}</MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 10; i++) await settle();
}

const text = () => host.textContent ?? '';
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? '');

const PAGES: [string, ReactNode, RegExp][] = [
  ['Overview', <Overview key="o" />, /No run yet|No agent has connected|No findings yet|No screens known/],
  ['Live feed', <LiveFeed key="l" />, /No agents connected/],
  ['Map', <MapPage key="m" />, /No screens yet|0 screens/],
  ['Queue', <Queue key="q" />, /Nothing running or queued/],
  ['Findings', <FindingsPage key="f" />, /All 0|No findings here/],
  ['Runs', <Runs key="r" />, /No runs yet/],
  ['Personas', <Personas key="p" />, /No personas yet|0\s*personas/],
  ['Usage', <Usage key="u" />, /No account samples/],
  ['Settings › Target', <TargetSection key="t" />, /No project yet/],
  ['Settings › GitHub', <GitHubSection key="g" />, /No project yet/],
];

describe('failed requests are shown as errors, not as empty data', () => {
  it.each(PAGES)('%s', async (_name, page, emptyState) => {
    await render(failingApi(), page);
    expect(alerts().join('\n')).toMatch(/failed with HTTP 500/);
    expect(text()).not.toMatch(emptyState);
  });

  it('a failed project list says so in the shell instead of "No project yet"', async () => {
    await render(
      failingApi({}),
      <Routes>
        <Route path="/" element={<Layout />}>
          <Route path="settings/target" element={<TargetSection />} />
        </Route>
      </Routes>,
      '/settings/target',
    );
    expect(alerts().join('\n')).toMatch(/Couldn't load projects/);
    expect(text()).not.toMatch(/No project yet/);
  });

  it('Retry asks control again', async () => {
    let calls = 0;
    const api = failingApi();
    const call = api.call.bind(api);
    (api as { call: unknown }).call = async (op: string, args: unknown) => {
      if (op === 'listRuns') calls++;
      return call(op as never, args as never);
    };
    await render(api, <Runs />);
    const before = calls;
    const retry = [...host.querySelectorAll('[role="alert"] button')].find((b) => b.textContent === 'Retry') as HTMLButtonElement;
    await act(async () => retry.click());
    for (let i = 0; i < 5; i++) await settle();
    expect(calls).toBeGreaterThan(before);
  });
});

describe('pending requests show a loading status, not an empty page', () => {
  it.each(PAGES)('%s', async (_name, page, emptyState) => {
    await render(failingApi({ listProjects: [PROJECT] }, true), page);
    expect(host.querySelector('[role="status"][aria-busy="true"]')).not.toBeNull();
    expect(text()).not.toMatch(emptyState);
  });

  it('the shell waits for the project list before rendering a page', async () => {
    await render(
      failingApi({}, true),
      <Routes>
        <Route path="/" element={<Layout />}>
          <Route path="findings" element={<FindingsPage />} />
        </Route>
      </Routes>,
      '/findings',
    );
    expect(host.querySelector('main [role="status"][aria-busy="true"]')).not.toBeNull();
    expect(text()).not.toMatch(/All 0|No findings here/);
  });
});
