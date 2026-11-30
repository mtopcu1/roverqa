// @vitest-environment happy-dom
// When the session ends mid-use (control answers 401 to any request), the login form comes back. A failed start that
// is not a 401 says control can't be reached, with Retry, instead of rendering the app with no message.
import { QueryClientProvider, useMutation, useQuery } from '@tanstack/react-query';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { createQueryClient } from '../src/data/query-client.js';
import { AuthGate } from '../src/pages/AuthGate.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Signed in until `expire()`; then every call answers 401, like control after the session ends. */
function sessionApi() {
  let expired = false;
  const api = {
    mode: 'api',
    call: async (op: string) => {
      if (op === 'login') {
        expired = false;
        return { ok: true };
      }
      if (expired) throw new ApiRequestError(401, 'unauthorized', 'not signed in');
      if (op === 'getMe') return { kind: 'admin' };
      return [];
    },
    blobUrl: () => '',
    subscribe: () => () => {},
    now: () => Date.now(),
  } as unknown as Api;
  return { api, expire: () => (expired = true) };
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

const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
};

function Page({ api }: { api: Api }) {
  const q = useQuery({ queryKey: ['listRuns', {}], queryFn: () => api.call('listRuns' as never) });
  const m = useMutation({ mutationFn: () => api.call('stopRun' as never) });
  const [draft, setDraft] = useState('');
  return (
    <div data-testid="app">
      <input aria-label="draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <button type="button" onClick={() => q.refetch()}>
        refetch
      </button>
      <button type="button" onClick={() => m.mutate()}>
        mutate
      </button>
    </div>
  );
}

async function render(api: Api) {
  const qc = createQueryClient(api);
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <AuthGate api={api}>
          <Page api={api} />
        </AuthGate>
      </QueryClientProvider>,
    );
  });
  await settle();
}

const click = (label: string) => act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!.click());
const loginShown = () => !!host.querySelector('input[type="password"]');
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const draftInput = () => host.querySelector<HTMLInputElement>('input[aria-label="draft"]');

describe('session expiry', () => {
  it('a 401 on any query brings back the login form', async () => {
    const s = sessionApi();
    await render(s.api);
    expect(host.querySelector('[data-testid="app"]')).not.toBeNull();
    s.expire();
    await click('refetch');
    await settle();
    expect(loginShown()).toBe(true);
  });

  it('a 401 on a mutation brings back the login form', async () => {
    const s = sessionApi();
    await render(s.api);
    s.expire();
    await click('mutate');
    await settle();
    expect(loginShown()).toBe(true);
  });
});

describe('session ends during a change', () => {
  it('says the change was not saved, and keeps what the user typed through the sign-in', async () => {
    const s = sessionApi();
    await render(s.api);
    await type(draftInput()!, 'my long draft');
    s.expire();
    await click('mutate');
    await settle();
    expect(loginShown()).toBe(true);
    expect(host.querySelector('form')?.textContent).toMatch(/session ended/i);
    expect(host.querySelector('form')?.textContent).toMatch(/last change was not saved/i);
    await type(host.querySelector<HTMLInputElement>('input[type="password"]')!, 'pw');
    await act(async () => host.querySelector('form')!.requestSubmit());
    await settle();
    expect(loginShown()).toBe(false);
    expect(draftInput()?.value).toBe('my long draft');
  });

  it('a session that ends while reading says so, without claiming a change was lost', async () => {
    const s = sessionApi();
    await render(s.api);
    s.expire();
    await click('refetch');
    await settle();
    expect(host.querySelector('form')?.textContent).toMatch(/session ended/i);
    expect(host.querySelector('form')?.textContent).not.toMatch(/not saved/i);
  });

  it('the app behind the sign-in form cannot be reached by keyboard or screen reader', async () => {
    const s = sessionApi();
    await render(s.api);
    s.expire();
    await click('refetch');
    await settle();
    expect(draftInput()!.closest('[inert]')).not.toBeNull();
  });
});

describe('failed start', () => {
  it('says control cannot be reached, with Retry, instead of rendering the app', async () => {
    let calls = 0;
    const api = {
      mode: 'api',
      call: async () => {
        calls++;
        throw new ApiRequestError(0, 'network', 'Cannot reach control: Failed to fetch');
      },
      blobUrl: () => '',
      subscribe: () => () => {},
      now: () => Date.now(),
    } as unknown as Api;
    await render(api);
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Cannot reach control/);
    expect(host.querySelector('[data-testid="app"]')).toBeNull();
    const before = calls;
    await click('Retry');
    await settle();
    expect(calls).toBeGreaterThan(before);
  });

  it('control answering with an error is not reported as unreachable, and names the ref to look up', async () => {
    const api = {
      mode: 'api',
      call: async () => {
        throw new ApiRequestError(500, 'internal', 'internal error', [], '01REF');
      },
      blobUrl: () => '',
      subscribe: () => () => {},
      now: () => Date.now(),
    } as unknown as Api;
    await render(api);
    const alert = host.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alert).not.toMatch(/Cannot reach control/);
    expect(alert).toMatch(/Control answered with an error/);
    expect(alert).toMatch(/01REF/);
    expect(alert).toMatch(/control's log/);
    expect(host.querySelector('[data-testid="app"]')).toBeNull();
  });
});
