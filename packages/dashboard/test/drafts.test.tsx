// @vitest-environment happy-dom
// Forms start from the entity they edit and never carry state over to another one: the Setup wizard's Target step
// saves the loaded project (not its placeholders) when the project arrives after the first render, and the Map's
// screen panel forgets a half-made split when the user opens another screen.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FixtureBundle, FixtureFiles } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { MapPage } from '../src/pages/MapPage.js';
import { Setup } from '../src/pages/Setup.js';
import { LimitsSection } from '../src/pages/settings/Limits.js';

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

const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};
const buttons = () => [...host.querySelectorAll('button')];
const byText = (re: RegExp) => buttons().find((b) => re.test(b.textContent ?? ''));

async function render(api: Api, path: string, element: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="*" element={element} />
            </Routes>
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

describe('Setup › Target app', () => {
  it('saves the loaded project when it arrives after the first render', async () => {
    const fixtures = createFixtureApi(loadBundle(), { speed: 1 });
    const project = await fixtures.call('getProject', { params: { project_id: 'prj_taskboard' } });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let patch: { name?: string; target?: unknown } | null = null;
    const api = {
      ...fixtures,
      call: async (op: string, args: { body?: unknown }) => {
        if (op === 'getProject') await gate; // a cold cache: the project comes after the step rendered
        if (op === 'updateProject') {
          patch = args.body as typeof patch;
          return project;
        }
        return fixtures.call(op as never, args as never);
      },
    } as unknown as Api;
    await render(api, '/setup?step=target', <Setup />);
    release();
    await settle();
    await act(async () => byText(/^Save project$/)?.click());
    await settle();
    expect(patch).not.toBeNull();
    expect(patch!.name).toBe(project.name);
    expect(patch!.target).toEqual(project.target);
  });
});

function GoTo({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(to)}>
      go
    </button>
  );
}

describe('Map › screen panel', () => {
  it('forgets a half-made split when another screen opens', async () => {
    const api = createFixtureApi(loadBundle(), { speed: 1 });
    const map = await api.call('getMap', { params: { project_id: 'prj_taskboard' } });
    const withObs = [];
    for (const s of map.screens) {
      const d = await api.call('getScreen', { params: { screen_id: s.id } });
      if (d.observations.length > 1) withObs.push(s.id);
    }
    const [a, b] = withObs;
    expect(b).toBeDefined();
    await render(
      api,
      `/map?screen=${a}`,
      <>
        <MapPage />
        <GoTo to={`/map?screen=${b}`} />
      </>,
    );
    const panel = () => host.querySelector('[data-testid="screen-panel"]')!;
    await act(async () => [...panel().querySelectorAll('button')].find((x) => x.textContent === 'Split')!.click());
    await settle(3);
    const tile = panel().querySelector('button[title]') as HTMLButtonElement;
    await act(async () => tile.click());
    expect(byText(/^Split 1$/)).toBeDefined();
    await act(async () => byText(/^go$/)!.click());
    await settle();
    expect(byText(/^Split \d+$/)).toBeUndefined();
  });
});

describe('Settings › Limits', () => {
  it('a failed Timeouts save shows its error under Timeouts only, not under the caps', async () => {
    const fixtures = createFixtureApi(loadBundle(), { speed: 1 });
    const api = {
      ...fixtures,
      call: async (op: string, args: unknown) => {
        if (op === 'updateSettings') throw new Error('timeouts refused');
        return fixtures.call(op as never, args as never);
      },
    } as unknown as Api;
    await render(api, '/', <LimitsSection />);
    const form = () => host.querySelector('[data-testid="timeouts-form"]')!;
    const input = form().querySelector('input')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      set.call(input, String(Number(input.value) + 1));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => [...form().querySelectorAll('button')].find((b) => /^Save/.test(b.textContent ?? ''))!.click());
    await settle();
    expect(form().textContent).toMatch(/timeouts refused/);
    const errors = [...host.querySelectorAll('.notice.danger')].filter((n) => /timeouts refused/.test(n.textContent ?? ''));
    expect(errors).toHaveLength(1);
  });
});
