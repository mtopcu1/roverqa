// @vitest-environment happy-dom
// Narrow screens: the sidebar's Menu button opens the navigation as a drawer that behaves like a modal (focus moves in,
// Escape and the backdrop close it, focus returns to Menu) and closes when a link changes the page. The layout itself
// (which width shows what) is CSS, checked in e2e/responsive.spec.ts.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Layout } from '../src/components/Layout.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { loadBundle } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

async function render() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={createFixtureApi(loadBundle(), { speed: 1 })}>
          <MemoryRouter initialEntries={['/']}>
            <Routes>
              <Route element={<Layout />}>
                <Route index element={<h1>Overview page</h1>} />
                <Route path="runs" element={<h1>Runs page</h1>} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 6; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
}

const menu = () => host.querySelector<HTMLButtonElement>('button.menu-btn')!;
const sidebar = () => host.querySelector<HTMLElement>('aside.sidebar')!;
const backdrop = () => host.querySelector<HTMLElement>('[data-testid="drawer-backdrop"]');
const press = (key: string) => act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

describe('the narrow-screen Menu', () => {
  it('is a disclosure button for the drawer that holds the navigation', async () => {
    await render();
    expect(menu().textContent).toBe('Menu');
    expect(menu().getAttribute('aria-expanded')).toBe('false');
    const drawer = host.querySelector(`#${menu().getAttribute('aria-controls')}`)!;
    expect(drawer.querySelector('nav[aria-label="Main"]')).not.toBeNull();
    expect(drawer.querySelector('select[aria-label="Project"]')).not.toBeNull();
    expect(backdrop()).toBeNull();
  });

  // Focus going back to Menu on close needs the closed drawer hidden by CSS, which happy-dom doesn't apply: e2e checks it.
  it('opens with focus inside, and Escape closes it', async () => {
    await render();
    act(() => menu().click());
    expect(menu().getAttribute('aria-expanded')).toBe('true');
    expect(sidebar().classList).toContain('open');
    expect(backdrop()).not.toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Project');
    press('Escape');
    expect(menu().getAttribute('aria-expanded')).toBe('false');
    expect(sidebar().classList).not.toContain('open');
  });

  it('closes on a backdrop click and when a link changes the page', async () => {
    await render();
    act(() => menu().click());
    act(() => backdrop()!.click());
    expect(menu().getAttribute('aria-expanded')).toBe('false');
    act(() => menu().click());
    const runs = [...host.querySelectorAll<HTMLAnchorElement>('nav a')].find((a) => a.textContent === 'Runs')!;
    await act(async () => runs.click());
    expect(host.querySelector('h1')?.textContent).toBe('Runs page');
    expect(menu().getAttribute('aria-expanded')).toBe('false');
    expect(backdrop()).toBeNull();
  });
});
