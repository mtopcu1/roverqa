// @vitest-environment happy-dom
// Keyboard and screen-reader paths: every run and agent row has a link, a page change sets the window title and moves
// focus to the new page's heading, Settings › Save reports its outcome in a live region and keeps focus, and every
// toggle that marks its choice with a class also exposes it to assistive tech.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../src/App.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { SaveRow } from '../src/pages/settings/common.js';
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

const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};

async function renderApp(path: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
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
  return router;
}

describe('rows that open a page have a link', () => {
  it('each run on Runs links to its report and replay', async () => {
    await renderApp('/runs');
    const rows = [...host.querySelectorAll('[data-testid="runs-table"] tbody tr.clickable')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.querySelector('a[href^="/runs/"]'), row.textContent ?? '').not.toBeNull();
  });

  it('each agent on Overview links to its live feed', async () => {
    await renderApp('/');
    const rows = [...host.querySelectorAll('[data-testid="agents-table"] tbody tr.clickable')];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.querySelector('a[href^="/live?agent="]'), row.textContent ?? '').not.toBeNull();
  });

  it('following a run link opens the run', async () => {
    const router = await renderApp('/runs');
    const link = host.querySelector<HTMLAnchorElement>('[data-testid="runs-table"] a[href^="/runs/"]')!;
    await act(async () => link.click());
    await settle();
    expect(router.state.location.pathname).toBe(link.getAttribute('href'));
  });
});

describe('a page change is announced', () => {
  it('each page sets the window title from its heading', async () => {
    await renderApp('/findings');
    expect(document.title).toBe('Findings · Rover QA');
    act(() => root.unmount());
    root = createRoot(host);
    await renderApp('/settings/limits');
    expect(document.title).toBe('Settings › Limits & usage caps · Rover QA');
  });

  it('choosing a sidebar item moves focus to the new page heading', async () => {
    await renderApp('/');
    // Findings carries its open count after the label.
    const link = host.querySelector<HTMLAnchorElement>('nav[aria-label="Main"] a[href="/findings"]')!;
    link.focus();
    await act(async () => link.click());
    await settle();
    const h1 = host.querySelector('main h1');
    expect(h1?.textContent).toBe('Findings');
    expect(document.activeElement).toBe(h1);
  });

  it('a redirect on first load leaves focus alone, so the skip link stays the first Tab stop', async () => {
    const router = await renderApp('/settings');
    expect(router.state.location.pathname).toBe('/settings/health');
    expect(document.activeElement).toBe(document.body);
  });

  it('a change inside the page that keeps the focused control leaves focus there', async () => {
    await renderApp('/findings');
    const row = host.querySelector<HTMLAnchorElement>('a.finding-row')!;
    row.focus();
    await act(async () => row.click());
    await settle();
    expect(document.activeElement).toBe(row);
  });
});

describe('Settings › Save', () => {
  const save = (props: Partial<Parameters<typeof SaveRow>[0]>, onSave = vi.fn()) =>
    act(() => root.render(<SaveRow onSave={onSave} pending={false} saved={false} dirty error={null} {...props} />));
  const btn = () => host.querySelector<HTMLButtonElement>('button')!;

  it('says "Saved" in a status region that is there before the save', () => {
    save({});
    const status = host.querySelector('[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toBe('');
    save({ dirty: false, saved: true });
    expect(host.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent).toBe('Saved');
  });

  it('announces a failed save as an alert', () => {
    save({ error: new Error('updateSettings failed') });
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/updateSettings failed/);
  });

  it('keeps Save focusable when there is nothing to save, and ignores it', () => {
    const onSave = vi.fn();
    save({ dirty: false, saved: true }, onSave);
    expect(btn().disabled).toBe(false);
    expect(btn().getAttribute('aria-disabled')).toBe('true');
    act(() => btn().click());
    expect(onSave).not.toHaveBeenCalled();
    save({ dirty: true }, onSave);
    expect(btn().getAttribute('aria-disabled')).toBe('false');
    act(() => btn().click());
    expect(onSave).toHaveBeenCalledOnce();
  });
});

const SRC = `${resolve(process.cwd(), 'src')}/`;
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.tsx') ? [p] : [];
  });

/** The JSX opening tag that starts at `start`: up to the first `>` outside braces. */
function openingTag(src: string, start: number): string {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

describe('selected state', () => {
  it('a button or link that marks its choice with a class also sets aria-pressed, aria-selected or aria-current', () => {
    const missing: string[] = [];
    for (const f of walk(SRC)) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/<(button|a|Link)\b/g)) {
        const tag = openingTag(src, m.index);
        if (!/className=\{`[^`]*\?\s*'(active|selected|current)'/.test(tag)) continue;
        if (/aria-(pressed|selected|current)=/.test(tag)) continue;
        missing.push(`${f.slice(SRC.length)}:${src.slice(0, m.index).split('\n').length}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
