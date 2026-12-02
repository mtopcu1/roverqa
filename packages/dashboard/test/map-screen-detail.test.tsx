// @vitest-environment happy-dom
// Map › screen detail: with an engine that serves elements and revisits, the panel has Overview, Elements and
// Revisits tabs and opens the one the URL names; with one that serves only elements, only that tab joins the
// overview; without one, the panel is the overview alone, as before.

import type { Screen } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScreenDetail } from '../src/components/map/ScreenDetail.js';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { loadBundle, loadHosts } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bundle = loadBundle();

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
const unavailable = { available: false, unavailable: 'not_offered', items: [] };

/** The fixture API, with the views named in `off` answered as an engine that doesn't serve them. */
function fixtureApi(off: string[] = []): Api {
  const api = createFixtureApi(bundle, { clock: () => Date.parse('2030-01-01T00:00:00Z'), hosts: loadHosts() });
  return {
    ...api,
    call: (async (op: string, args: never) => (off.includes(op) ? unavailable : api.call(op as never, args))) as Api['call'],
  };
}

async function render(api: Api, url: string) {
  const map = await api.call('getMap', { params: { project_id: bundle.project.id } });
  const screen = map.screens.find((s: Screen) => s.id === 'scr_tasks');
  if (!screen) throw new Error('no tasks screen');
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[url]}>
            <ScreenDetail screen={screen} overview={<div data-testid="overview">overview</div>} />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 10; i++) await settle();
}

const q = (sel: string) => host.querySelector(sel);
const tabs = () => [...host.querySelectorAll('[role=tab]')].map((t) => t.textContent);

describe('Map › screen detail', () => {
  it('offers Overview, Elements and Revisits and opens the tab the URL names', async () => {
    await render(fixtureApi(), '/map?screen=scr_tasks&tab=revisits');
    expect(tabs()).toEqual(['Overview', 'Elements (3)', 'Revisits (1)']);
    expect(q('[aria-selected=true]')?.textContent).toMatch(/Revisits/);
    expect(q('[data-testid=screen-revisits]')).not.toBeNull();
    expect(q('[data-testid=overview]')).toBeNull();
    expect(q('[data-testid=change-unexplained]')?.textContent).toMatch(/listed for review only/);
  });

  it('an element named in the URL opens with its identity, pattern and deviation', async () => {
    await render(fixtureApi(), '/map?screen=scr_tasks&tab=elements&element=el_tasks_icon');
    expect(q('[data-testid=element-identity]')?.textContent).toMatch(/Nesting.*icon in row/);
    expect(q('[data-testid=element-patterns]')?.textContent).toMatch(/Removes its row: 12 of 12/);
    expect(q('[data-testid=element-lead]')?.getAttribute('href')).toMatch(/^\/leads\?lead=/);
  });

  it('with only elements served, the Revisits tab is left out and a revisits link falls back to the overview', async () => {
    await render(fixtureApi(['listScreenRevisits']), '/map?screen=scr_tasks&tab=revisits');
    expect(tabs()).toEqual(['Overview', 'Elements (3)']);
    expect(q('[data-testid=overview]')).not.toBeNull();
  });

  it('without an engine that serves either, the panel is the overview alone', async () => {
    await render(fixtureApi(['listScreenElements', 'listScreenRevisits']), '/map?screen=scr_tasks&tab=elements');
    expect(q('[role=tablist]')).toBeNull();
    expect(q('[data-testid=screen-detail]')).toBeNull();
    expect(q('[data-testid=overview]')).not.toBeNull();
  });
});
