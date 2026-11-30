// @vitest-environment happy-dom
// Outcomes are announced and focus is never dropped: the host actions popup moves focus to what it opens and back to
// its button, side actions report failures as alerts and results in status regions, charts have a name, and the
// single-key Launch shortcut can be turned off.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReproPdfButton } from '../src/components/evidence/ReproPdfButton.js';
import { FileIssueDialog } from '../src/components/findings/FileIssueDialog.js';
import { Layout } from '../src/components/Layout.js';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { setShortcuts } from '../src/data/shortcuts.js';
import { AppearanceSection } from '../src/pages/settings/Appearance.js';
import { CopyButton } from '../src/pages/settings/common.js';
import { HostsSection } from '../src/pages/settings/Hosts.js';
import { VisionEndpointCard } from '../src/pages/settings/Vision.js';
import { loadBundle, loadHosts } from './load.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The sample dataset, where the listed operations fail with HTTP 500. */
function failing(...ops: string[]): Api {
  const api = createFixtureApi(loadBundle(), { speed: 1, hosts: loadHosts() });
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
  localStorage.clear();
});

const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};

async function render(ui: ReactNode, api: Api = failing(), path = '/') {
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

const button = (name: string, within: ParentNode = host) =>
  [...within.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name)!;
const press = async (key: string) => {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
};

describe('host actions popup', () => {
  const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Actions for build-box-1"]')!;
  const open = async () => {
    trigger().focus();
    await act(async () => trigger().click());
  };

  it('is a disclosure of buttons, not a menu without menu keys', async () => {
    await render(<HostsSection />);
    await open();
    expect(trigger().getAttribute('aria-expanded')).toBe('true');
    expect(trigger().hasAttribute('aria-haspopup')).toBe(false);
    expect(host.querySelector('[role="menu"], [role="menuitem"]')).toBeNull();
    expect(button('Set max agents')).toBeDefined();
  });

  it('Set max agents focuses the number field; Escape closes and returns focus to the button', async () => {
    await render(<HostsSection />);
    await open();
    await act(async () => button('Set max agents').click());
    const field = host.querySelector('.menu-form input[type="number"]');
    expect(field?.closest('label')?.textContent).toMatch(/Max agents on build-box-1/);
    expect(document.activeElement).toBe(field);
    await press('Escape');
    expect(host.querySelector('.menu-form')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it('Revoke & remove focuses Cancel in a described alertdialog; Cancel returns focus to the button', async () => {
    await render(<HostsSection />);
    await open();
    await act(async () => button('Revoke & remove').click());
    const dialog = host.querySelector('[role="alertdialog"]')!;
    const described = document.getElementById(dialog.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toMatch(/can never connect again/);
    expect(document.activeElement).toBe(button('Cancel', dialog));
    await act(async () => button('Cancel', dialog).click());
    expect(document.activeElement).toBe(trigger());
  });

  it('a failed action is an alert', async () => {
    await render(<HostsSection />, failing('updateHost'));
    await open();
    await act(async () => button('Drain').click());
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/updateHost failed/);
  });
});

describe('side actions announce their outcome', () => {
  it('Create GitHub issue failed: the dialog is described by the error and the hint', async () => {
    await render(
      <FileIssueDialog
        result={{ ok: false, error: new ApiRequestError(503, 'unavailable', 'GitHub: no access') }}
        hasGithub
        retrying={false}
        onRetry={() => {}}
        onClose={() => {}}
      />,
    );
    const dialog = host.querySelector('[role="dialog"]')!;
    const ids = (dialog.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
    const description = ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(description).toMatch(/GitHub: no access/);
    expect(description).toContain(host.querySelector('[data-testid="file-issue-hint"]')?.textContent?.trim());
  });

  it('a PDF that fails to build is an alert', async () => {
    const bundle = loadBundle();
    const api = {
      ...createFixtureApi(bundle, { speed: 1 }),
      blobUrl: () => {
        throw new Error('blob store down');
      },
    } as Api;
    const steps = [{ image: { sha256: 'abc' }, before: null }] as never;
    await render(<ReproPdfButton api={api} finding={bundle.findings[0]!} steps={steps} cover={{ area: null, screen: null, run: null }} />);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="repro-pdf"]')!.click());
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/blob store down/);
  });

  it('the vision test result sits in a status region', async () => {
    await render(<VisionEndpointCard endpointId="vep_localgpu" />, createFixtureApi(loadBundle(), { speed: 1 }));
    expect(host.querySelector('[data-testid="vision-test"]')?.closest('[role="status"]')).not.toBeNull();
  });

  it('Copy says "Copied" in a status region', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
    await render(<CopyButton text="hello" />);
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toBe('');
    await act(async () => button('Copy').click());
    expect(status?.textContent).toBe('Copied');
  });
});

const SRC = `${resolve(process.cwd(), 'src')}/`;
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.tsx') ? [p] : [];
  });

describe('charts', () => {
  it('every chart has a title, so its application region has a name', () => {
    const unnamed: string[] = [];
    for (const f of walk(SRC)) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/<(LineChart|BarChart|AreaChart|ComposedChart|PieChart)\b[^>]*>/g))
        if (!/\btitle=/.test(m[0])) unnamed.push(`${f.slice(SRC.length)}:${src.slice(0, m.index).split('\n').length}`);
    }
    expect(unnamed).toEqual([]);
  });
});

describe('the Launch shortcut', () => {
  const app = () => (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<h1>Overview page</h1>} />
      </Route>
    </Routes>
  );
  const pressL = async () => {
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true })));
    await settle(4);
  };

  it('opens Launch by default', async () => {
    await render(app(), createFixtureApi(loadBundle(), { speed: 1 }));
    await pressL();
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('does nothing once turned off, and the sidebar hint goes away', async () => {
    setShortcuts(false);
    await render(app(), createFixtureApi(loadBundle(), { speed: 1 }));
    expect(host.querySelector('[data-testid="launch-button"] kbd')).toBeNull();
    await pressL();
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it('Settings › Appearance turns it off and on', async () => {
    await render(<AppearanceSection />, createFixtureApi(loadBundle(), { speed: 1 }));
    const box = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((i) =>
      i.closest('label')?.textContent?.includes('Keyboard shortcut'),
    )!;
    expect(box.checked).toBe(true);
    await act(async () => box.click());
    expect(box.checked).toBe(false);
    expect(localStorage.getItem('roverqa.shortcuts')).toBe('off');
  });
});
