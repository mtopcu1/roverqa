// @vitest-environment happy-dom
// The setup wizard edits settings with the same forms as Settings (Vision, Brain, Target app, GitHub defaults), so a
// field or a rule added to one is in both, and Settings does not depend on the wizard.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProjectConfig, Settings } from '@roverqa/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { ApiProvider } from '../src/data/hooks.js';
import { Setup } from '../src/pages/Setup.js';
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

/** The sample, recording the body of every settings and project save. */
function recording(change: (b: ReturnType<typeof loadBundle>) => void = () => {}) {
  const b = loadBundle();
  change(b);
  const fixtures = createFixtureApi(b, { speed: 1 });
  const saved: { settings: Partial<Settings>[]; project: Partial<ProjectConfig>[] } = { settings: [], project: [] };
  const api = {
    ...fixtures,
    call: async (op: string, args: { body?: unknown }) => {
      if (op === 'updateSettings') saved.settings.push(args.body as Partial<Settings>);
      if (op === 'updateProject') saved.project.push(args.body as Partial<ProjectConfig>);
      return fixtures.call(op as never, args as never);
    },
  } as unknown as Api;
  return { api, fixtures, saved };
}

async function render(api: Api, step: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter initialEntries={[`/setup?step=${step}`]}>
            <Setup />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  await settle();
}

const byTestId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const labelled = (box: Element, text: RegExp) =>
  [...box.querySelectorAll('label')].find((l) => text.test(l.textContent ?? ''))?.querySelector<HTMLInputElement>('input, textarea');
async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function click(box: Element, text: RegExp) {
  await act(async () => [...box.querySelectorAll('button')].find((b) => text.test(b.textContent ?? ''))!.click());
  await settle();
}

describe('the setup wizard uses the Settings forms', () => {
  it('Vision: the Settings endpoint card, which saves the first endpoint in place', async () => {
    const { api, fixtures, saved } = recording();
    const settings = await fixtures.call('getSettings', {});
    const second = { ...settings.vision_endpoints[0]!, id: 'vep_second', name: 'Second' };
    await fixtures.call('updateSettings', { body: { vision_endpoints: [...settings.vision_endpoints, second] } });
    await render(api, 'vision');
    const card = byTestId('vision-endpoint')!;
    expect(card, 'the Settings vision card').not.toBeNull();
    expect(card.querySelector('select[aria-label="API key"]'), 'the API key comes from Secrets').not.toBeNull();
    await type(labelled(card, /^Base URL/)!, 'http://vision.example:8000/v1');
    await click(card, /^Save$/);
    const eps = saved.settings.at(-1)?.vision_endpoints ?? [];
    expect(eps.map((e) => e.id)).toEqual(['vep_localgpu', 'vep_second']);
    expect(eps[0]!.base_url).toBe('http://vision.example:8000/v1');
  });

  it('Vision: with no endpoint yet, the card adds one and offers no Cancel', async () => {
    const { api, fixtures } = recording();
    await fixtures.call('updateSettings', { body: { vision_endpoints: [] } });
    await render(api, 'vision');
    const card = byTestId('vision-endpoint')!;
    expect(card).not.toBeNull();
    expect([...card.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Cancel');
  });

  it('Brain: the Settings brain form, with the setup token secret and how sessions continue', async () => {
    const { api } = recording();
    await render(api, 'brain');
    const form = byTestId('brain-form')!;
    expect(form, 'the Settings brain form').not.toBeNull();
    expect(form.querySelector('select[aria-label="Setup token"]')).not.toBeNull();
    expect(form.textContent).toMatch(/Keep headless sessions going with/);
    expect(host.textContent, 'the wizard still says how to get the token').toMatch(/claude setup-token/);
  });

  it('Target: the Settings target fields, plus the issue repo', async () => {
    const { api } = recording();
    await render(api, 'target');
    const fields = byTestId('target-fields')!;
    expect(fields, 'the Settings target fields').not.toBeNull();
    expect(labelled(fields, /^Reset command/)).toBeTruthy();
    expect(labelled(fields, /^Expected to vary/)).toBeTruthy();
    expect(labelled(host, /^GitHub repo for issues/)).toBeTruthy();
  });

  it('connecting an issue repo in the wizard starts from the Settings defaults', async () => {
    const { api, saved } = recording((b) => {
      b.project.github = null;
    });
    await render(api, 'target');
    await type(labelled(host, /^GitHub repo for issues/)!, 'example-org/app');
    await click(host, /^Save project$/);
    expect(saved.project.at(-1)?.github).toEqual({
      repo: 'example-org/app',
      evidence_branch: 'rover-evidence',
      labels: ['rover-qa'],
      token_ref: 'secret:GITHUB_TOKEN',
    });
  });

  it('Settings pages do not import the wizard', () => {
    const dir = resolve(process.cwd(), 'src/pages/settings');
    const importers = readdirSync(dir).filter((f) => /from '\.\.\/Setup\.js'/.test(readFileSync(join(dir, f), 'utf8')));
    expect(importers).toEqual([]);
  });
});
