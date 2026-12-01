// @vitest-environment happy-dom
// An action the user can't use right now is not rendered (or is replaced by what to do instead), never shown greyed
// out with no reason.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Layout } from '../src/components/Layout.js';
import { LaunchSheet } from '../src/components/launch/LaunchSheet.js';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { LiveFeed } from '../src/pages/LiveFeed.js';
import { MapPage } from '../src/pages/MapPage.js';
import { Overview } from '../src/pages/Overview.js';
import { Runs } from '../src/pages/Runs.js';
import { Setup } from '../src/pages/Setup.js';
import { AddHostDialog } from '../src/pages/settings/AddHost.js';
import { HostsSection } from '../src/pages/settings/Hosts.js';
import { VisionEndpointCard } from '../src/pages/settings/Vision.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Bundle = ReturnType<typeof FixtureBundle.parse>;
// happy-dom gives import.meta.url no file path, so read the sample dataset from the package directory.
const loadBundle = (): Bundle =>
  FixtureBundle.parse(
    Object.fromEntries(
      Object.keys(FixtureFiles).map((k) => [
        k,
        JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
      ]),
    ),
  );

/** The sample dataset after `change`, with operations in `answers` answered as given. */
function sample(change: (b: Bundle) => void = () => {}, answers: Record<string, unknown> = {}): Api {
  const b = loadBundle();
  change(b);
  const api = createFixtureApi(b, { speed: 1 });
  return {
    ...api,
    call: ((op: string, args: unknown) =>
      op in answers ? Promise.resolve(answers[op]) : api.call(op as never, args as never)) as Api['call'],
  };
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

async function render(api: Api, ui: ReactNode, path = '/') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 12; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

const buttons = () => [...host.querySelectorAll('button')].map((b) => b.textContent?.trim());

describe('actions that cannot be used are not rendered', () => {
  it('Overview: no Stop run without a running run', async () => {
    await render(
      sample((b) => {
        for (const r of b.runs) r.status = 'completed';
      }),
      <Overview />,
    );
    expect(buttons()).not.toContain('Stop run');
  });

  it('Live feed: no Pause / Stop agent without an agent', async () => {
    await render(sample(undefined, { listAgents: [] }), <LiveFeed />, '/live');
    expect(buttons()).not.toContain('Pause agent');
    expect(buttons()).not.toContain('Stop agent');
  });

  it('Map: no Re-run matching or Export without screens', async () => {
    await render(sample(undefined, { getMap: { version: 0, screens: [], transitions: [] }, listUncertainPairs: [] }), <MapPage />, '/map');
    expect(buttons()).not.toContain('Re-run matching');
    expect(buttons()).not.toContain('Export');
  });

  it('Map: no Re-run matching while the engine derives the map; Export stays', async () => {
    const api = sample();
    const map = await api.call('getMap', { params: { project_id: 'prj_taskboard' } });
    await render(sample(undefined, { getMap: { ...map, derived_by: 'engine' } }), <MapPage />, '/map');
    expect(buttons()).not.toContain('Re-run matching');
    expect(buttons()).toContain('Export');
  });

  it('Map: Re-run matching while control derives the map', async () => {
    await render(sample(), <MapPage />, '/map');
    expect(buttons()).toContain('Re-run matching');
  });

  it('sidebar: "Create a project" instead of a dead Launch button', async () => {
    await render(
      sample(undefined, { listProjects: [] }),
      <Routes>
        <Route path="/" element={<Layout />} />
      </Routes>,
    );
    expect(host.querySelector('[data-testid="launch-button"]:disabled')).toBeNull();
    expect(host.querySelector('a[href^="/setup"]')?.textContent).toMatch(/Create a project/);
  });

  it('Runs: no New run or Launch without a project, a link to create one', async () => {
    await render(sample(undefined, { listProjects: [] }), <Runs />, '/runs');
    expect(buttons()).not.toContain('New run');
    expect(buttons()).not.toContain('▶ Launch');
    expect(host.querySelector('a[href^="/setup"]')?.textContent).toMatch(/Create a project/);
  });

  it('vision endpoint: no Test button before the endpoint is saved, a hint instead', async () => {
    await render(sample(), <VisionEndpointCard endpointId={null} />);
    expect(buttons().filter((t) => /test/i.test(t ?? ''))).toEqual([]);
    expect(host.textContent).toMatch(/Save to test/);
  });

  it('host menu: an offline host offers no doctor or update', async () => {
    const sampleHosts = JSON.parse(readFileSync(resolve(process.cwd(), '../shared/fixtures/taskboard/hosts.json'), 'utf8')) as {
      status: string;
      platform: string;
    }[];
    const hosts = sampleHosts.filter((h) => h.platform !== 'manual').map((h) => ({ ...h, status: 'offline' }));
    await render(sample(undefined, { listHosts: hosts }), <HostsSection />);
    const menu = host.querySelector<HTMLButtonElement>('button[aria-label^="Actions for"]')!;
    await act(async () => menu.click());
    expect(buttons()).not.toContain('Run doctor');
    expect(buttons()).not.toContain('Update');
    expect(buttons()).toContain('Set max agents');
  });

  it('Add host: no Done before there is a host', async () => {
    await render(sample(), <AddHostDialog onClose={() => {}} />);
    expect(buttons()).toContain('Cancel');
    expect(buttons()).not.toContain('Done');
  });

  it('Launch: no GitHub checkbox without a repository, no Add line without personas', async () => {
    await render(
      sample((b) => {
        b.project.github = null;
        b.project.personas = [];
      }),
      <LaunchSheet request={{ kind: 'new' }} onClose={() => {}} />,
    );
    expect(host.textContent).not.toMatch(/File confirmed bugs to GitHub/);
    expect(host.textContent).toMatch(/Connect a repository/);
    expect(buttons().filter((t) => /add line/i.test(t ?? ''))).toEqual([]);
  });

  it('Setup › Target: no evidence branch field without a repository', async () => {
    await render(
      sample((b) => {
        b.project.github = null;
      }),
      <Setup />,
      '/setup?step=target',
    );
    expect(host.textContent).not.toMatch(/Evidence branch/);
    expect(host.querySelectorAll('input:disabled')).toHaveLength(0);
  });
});
