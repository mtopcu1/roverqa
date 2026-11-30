// @vitest-environment happy-dom
// Settings › Secrets: "Delete anyway" (force) is offered only after control said the secret is still in use (409),
// never after a failure that says nothing about its use (a network blip, a server error).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { ApiProvider } from '../src/data/hooks.js';
import { SecretsCard } from '../src/pages/settings/Secrets.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SECRET = {
  name: 'GH_TOKEN',
  kind: 'token',
  description: '',
  label: null,
  hint: 'ghp_…abcd',
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
  expires_at: null,
  mask_in_screenshots: true,
  used_by: [{ ref: 'secret:GH_TOKEN', path: 'projects[prj_a].github.token_ref', label: 'GitHub · Sample app' }],
};

/** Deletes answer with the queued errors in turn; every delete call's arguments are kept. */
function stubApi(errors: unknown[]) {
  const deletes: { query?: { force?: string } }[] = [];
  const api = {
    mode: 'api',
    call: async (op: string, args: { query?: { force?: string } }) => {
      if (op === 'listSecrets') return [SECRET];
      if (op === 'deleteSecret') {
        deletes.push(args);
        const e = errors.shift();
        if (e) throw e;
        return { ok: true };
      }
      return {};
    },
    blobUrl: () => '',
    subscribe: () => () => {},
    now: () => Date.now(),
  } as unknown as Api;
  return { api, deletes };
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

const tick = () => act(async () => new Promise((r) => setTimeout(r, 10)));

async function render(api: Api) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <MemoryRouter>
            <SecretsCard />
          </MemoryRouter>
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20 && !host.querySelector('[aria-label="Delete GH_TOKEN"]'); i++) await tick();
}

const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === text);

async function click(b: HTMLButtonElement | undefined) {
  expect(b).toBeDefined();
  await act(async () => b!.click());
  for (let i = 0; i < 5; i++) await tick();
}

describe('deleting a secret', () => {
  it.each([
    ['a server error', new ApiRequestError(500, 'internal', 'internal error', [], '01REF')],
    ['a network failure', new ApiRequestError(0, 'network', 'Cannot reach control: Failed to fetch')],
  ])('after %s keeps "Delete" and retries without force', async (_, error) => {
    const { api, deletes } = stubApi([error]);
    await render(api);
    await click(host.querySelector<HTMLButtonElement>('[aria-label="Delete GH_TOKEN"]')!);
    await click(button('Delete'));
    expect(deletes[0]!.query?.force).toBe('false');
    expect(button('Delete anyway')).toBeUndefined();
    await click(button('Delete'));
    expect(deletes[1]!.query?.force).toBe('false');
  });

  it('after control says the secret is in use offers "Delete anyway", says what uses it, and then forces', async () => {
    const conflict = new ApiRequestError(
      409,
      'conflict',
      'secret GH_TOKEN is still used by GitHub · Sample app; change those first or delete with force=true',
      [],
      undefined,
      { used_by: SECRET.used_by },
    );
    const { api, deletes } = stubApi([conflict]);
    await render(api);
    await click(host.querySelector<HTMLButtonElement>('[aria-label="Delete GH_TOKEN"]')!);
    await click(button('Delete'));
    const alert = host.querySelector('[role="alert"]')!.textContent!;
    expect(alert).toMatch(/Still used by GitHub · Sample app/);
    expect(alert).not.toMatch(/force=true/);
    await click(button('Delete anyway'));
    expect(deletes.map((d) => d.query?.force)).toEqual(['false', 'true']);
  });
});
