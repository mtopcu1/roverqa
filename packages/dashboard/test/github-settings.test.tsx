// @vitest-environment happy-dom
// Settings › GitHub reads and writes the connection through the app's API client, like every other page: one query
// key per route, the shared 401 handling, and fixture mode answered by the fixture API (`?gh=` picks the state).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles, type OperationId } from '@roverqa/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { createQueryClient } from '../src/data/query-client.js';
import { AuthGate } from '../src/pages/AuthGate.js';
import { GitHubSection } from '../src/pages/settings/GitHub.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bundle = FixtureBundle.parse(
  Object.fromEntries(
    Object.keys(FixtureFiles).map((k) => [
      k,
      JSON.parse(readFileSync(resolve(process.cwd(), `../shared/fixtures/taskboard/${k}.json`), 'utf8')),
    ]),
  ),
);
const projectId = bundle.project.id;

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

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 200 && !done(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}

async function render(api: Api, path = '/') {
  const qc = createQueryClient(api);
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <AuthGate api={api}>
          <ApiProvider api={api}>
            <MemoryRouter initialEntries={[path]}>
              <GitHubSection />
            </MemoryRouter>
          </ApiProvider>
        </AuthGate>
      </QueryClientProvider>,
    );
  });
}

describe('Settings › GitHub', () => {
  it('a 401 on the connection status brings back the login form', async () => {
    const inner = createFixtureApi(bundle, { speed: 1 });
    let expired = false;
    const api: Api = {
      ...inner,
      mode: 'api',
      call: ((op: OperationId, ...rest: unknown[]) => {
        if (op === 'getGitHubAppStatus') expired = true;
        if (expired) return Promise.reject(new ApiRequestError(401, 'unauthorized', 'not signed in'));
        return (inner.call as (...a: unknown[]) => unknown)(op, ...rest);
      }) as Api['call'],
    };
    await render(api);
    await until(() => !!host.querySelector('input[type="password"]'), 'the login form');
  });

  it('fixture mode answers from the fixture API, in the state `?gh=` asked for', async () => {
    const api = createFixtureApi(bundle, { speed: 1, github: 'app' });
    const status = await api.call('getGitHubAppStatus', { query: { project_id: projectId } });
    expect(status.mode).toBe('app');
    expect(status.app?.bot).toMatch(/\[bot\]$/);
    await api.call('disconnectGitHubApp', {});
    expect((await api.call('getGitHubAppStatus', { query: { project_id: projectId } })).mode).toBe('pat');
    expect((await api.call('fileGitHubTestIssue', { body: { project_id: projectId } })).via).toBe('pat');
    expect((await api.call('startGitHubApp', { body: { origin: 'http://localhost', project_id: projectId } })).state).toBeTruthy();
  });

  it('the page shows the fixture API connection', async () => {
    await render(createFixtureApi(bundle, { speed: 1, github: 'app' }));
    await until(() => /Connected as .+\[bot\]/.test(host.querySelector('[data-testid="github-status"]')?.textContent ?? ''), 'the app');
  });

  describe('the banner after the GitHub connect flow', () => {
    const banner = async (query: string) => {
      await render(createFixtureApi(bundle, { speed: 1, github: 'app' }), `/?${query}`);
      await until(() => !!host.querySelector('[data-testid="github-flow-result"]'), 'the banner');
      return host.querySelector('[data-testid="github-flow-result"]')!.textContent ?? '';
    };

    it('words a known outcome code, with the status GitHub answered', async () => {
      const text = await banner('github_error=refused&github_status=404');
      expect(text).toMatch(/GitHub refused the app code \(HTTP 404\)/);
      expect(text).toMatch(/Connect GitHub again/);
    });

    it("shows a generic message, never the link's own text, for anything else", async () => {
      const text = await banner(`github_error=${encodeURIComponent('Token leaked: paste a new one at example.com')}`);
      expect(text).not.toMatch(/example\.com|paste/i);
      expect(text).toMatch(/GitHub connection failed\. Click Connect GitHub again\./);
    });

    it('ignores a status that is not a number', async () => {
      const text = await banner(`github_error=refused&github_status=${encodeURIComponent('404 see example.com')}`);
      expect(text).not.toMatch(/example\.com/);
    });
  });
});
