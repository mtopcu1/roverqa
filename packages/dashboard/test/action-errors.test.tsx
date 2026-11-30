// @vitest-environment happy-dom
// A failed action says so next to the action, a sheet whose data failed to load says so instead of "Loading…" forever,
// and a page that crashes shows an error page instead of a blank window.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, MemoryRouter, type RouteObject, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../src/App.js';
import { LaunchSheet } from '../src/components/launch/LaunchSheet.js';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { FindingsPage } from '../src/pages/Findings.js';
import { MapPage } from '../src/pages/MapPage.js';
import { Overview } from '../src/pages/Overview.js';
import { Setup } from '../src/pages/Setup.js';
import { AddHostDialog } from '../src/pages/settings/AddHost.js';
import { Credentials } from '../src/pages/settings/Credentials.js';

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

/** The sample dataset, where the listed operations fail with HTTP 500. */
function failing(...ops: string[]): Api {
  const api = createFixtureApi(loadBundle(), { speed: 1 });
  return {
    ...api,
    call: ((op: string, args: unknown) =>
      ops.includes(op)
        ? Promise.reject(new ApiRequestError(500, 'internal', `${op} failed with HTTP 500`))
        : api.call(op as never, args as never)) as Api['call'],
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

const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};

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
  await settle();
}

const button = (name: string | RegExp) =>
  [...host.querySelectorAll('button')].find((b) =>
    typeof name === 'string' ? b.textContent?.trim() === name : name.test(b.textContent ?? ''),
  );
const click = async (name: string | RegExp) => {
  const b = button(name);
  if (!b) throw new Error(`no button ${name}`);
  await act(async () => b.click());
  await settle();
};
const alerts = () => [...host.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? '').join(' | ');

describe('a failed action says so', () => {
  it('Stop run', async () => {
    await render(failing('stopRun'), <Overview />);
    await click('Stop run');
    expect(alerts()).toMatch(/stopRun failed/);
  });

  it('a map pair decision', async () => {
    await render(failing('resolveUncertainPair'), <MapPage />, '/map');
    await click('Same screen');
    expect(alerts()).toMatch(/resolveUncertainPair failed/);
  });

  it('the issue sync that runs when Findings opens', async () => {
    await render(failing('syncIssues'), <FindingsPage />, '/findings');
    expect(alerts()).toMatch(/syncIssues failed/);
  });

  it('revoking an agent token', async () => {
    await render(failing('revokeToken'), <Setup />, '/setup?step=control');
    await click('Revoke');
    expect(alerts()).toMatch(/revokeToken failed/);
  });

  it('deleting a credential', async () => {
    await render(failing('deleteCredential'), <Credentials projectId="prj_taskboard" />);
    await click('Delete');
    expect(alerts()).toMatch(/deleteCredential failed/);
  });

  it('removing a host that never joined: the dialog stays open with the error', async () => {
    const onClose = vi.fn();
    await render(failing('removeHost'), <AddHostDialog onClose={onClose} />);
    const name = host.querySelector<HTMLInputElement>('input.input.mono')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'box-2');
      name.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Create join token');
    await click(/Cancel/);
    expect(alerts()).toMatch(/removeHost failed/);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('a sheet whose data failed to load', () => {
  it('Launch says it could not load the project, with Retry', async () => {
    await render(failing('getProject'), <LaunchSheet request={{ kind: 'new' }} onClose={() => {}} />);
    expect(host.textContent).not.toMatch(/Loading…/);
    expect(host.textContent).toMatch(/Couldn't load/);
    expect(button('Retry')).toBeDefined();
  });
});

/** A page that throws while rendering. */
function Boom(): never {
  throw new Error('render exploded');
}

describe('a page that crashes', () => {
  it('shows an error page with a way back, not a blank window', async () => {
    const qc = new QueryClient();
    const router = createMemoryRouter([{ ...routes[0], index: false, children: [{ path: 'boom', element: <Boom /> }] } as RouteObject], {
      initialEntries: ['/boom'],
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <ApiProvider api={createFixtureApi(loadBundle(), { speed: 1 })}>
            <RouterProvider router={router} />
          </ApiProvider>
        </QueryClientProvider>,
      );
    });
    await settle();
    expect(host.textContent).toMatch(/Something went wrong/);
    expect(host.textContent).toMatch(/render exploded/);
    expect(host.querySelector('a[href="/"]')).not.toBeNull();
  });
});
