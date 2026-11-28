// @vitest-environment happy-dom
// Map › Re-run matching: the button says what happened. A finished pass shows the map version it produced, a
// queued one says it started, and a refused one shows control's error instead of failing silently.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { MapPage } from '../src/pages/MapPage.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const derivation = (finished: boolean) => ({
  id: 'drv_x0000001',
  project_id: 'prj_x0000001',
  reason: 'manual',
  matcher_version: 1,
  embedder_model: 'test',
  match_threshold: 0.9,
  started_at: '2026-11-26T00:00:00Z',
  finished_at: finished ? '2026-11-26T00:00:01Z' : null,
  map_version: 7,
});

// Matching is offered once the map has a screen: one from the sample dataset.
const screen = JSON.parse(readFileSync(resolve(process.cwd(), '../shared/fixtures/taskboard/screens.json'), 'utf8'))[0];

/** Only what the page reads, plus a scripted answer for the recompute call. */
function stubApi(recompute: () => Promise<unknown>): Api {
  return {
    mode: 'fixture',
    call: async (op: string) => {
      if (op === 'listProjects') return [{ id: 'prj_x0000001', name: 'Sample' }];
      if (op === 'getMap') return { screens: [screen], transitions: [] };
      if (op === 'recomputeMap') return recompute();
      return [];
    },
    blobUrl: () => '',
    subscribe: () => () => {},
    now: () => Date.now(),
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
const button = () => [...host.querySelectorAll('button')].find((b) => /matching/i.test(b.textContent ?? ''))!;

async function clickRematch(api: Api) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <MapPage />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && button()?.disabled !== false; i++) await settle();
  expect(button().disabled).toBe(false);
  await act(async () => button().click());
  for (let i = 0; i < 5; i++) await settle();
}

describe('Map › Re-run matching', () => {
  it('confirms a finished pass with the map version it produced', async () => {
    await clickRematch(stubApi(async () => derivation(true)));
    expect(host.querySelector('[data-testid="rematch-result"]')?.textContent).toMatch(/map v7/);
  });

  it('says a queued pass has started', async () => {
    await clickRematch(stubApi(async () => derivation(false)));
    expect(host.querySelector('[data-testid="rematch-result"]')?.textContent).toMatch(/started/i);
  });

  it('shows the error when control refuses', async () => {
    await clickRematch(
      stubApi(async () => {
        throw new ApiRequestError(409, 'conflict', 'a derivation is already running');
      }),
    );
    expect(host.querySelector('[data-testid="rematch-result"]')?.textContent).toMatch(/already running/);
    expect(button().disabled).toBe(false);
  });
});
