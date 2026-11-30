// @vitest-environment happy-dom
// AuthGate: "Connecting to control…" while the first request is pending (never a blank window), a notice with Retry
// when control doesn't answer within 10 s.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Api, ApiRequestError } from '../src/data/api.js';
import { AuthGate } from '../src/pages/AuthGate.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function api(getMe: () => Promise<unknown>): Api {
  return {
    mode: 'api',
    call: async (op: string) => {
      if (op === 'getMe') return getMe();
      throw new ApiRequestError(404, 'not_found', `${op} not stubbed`);
    },
    blobUrl: () => '',
    subscribe: () => () => {},
    now: () => Date.now(),
  } as unknown as Api;
}

/** Control answers 401 to getMe (signed out); login does what `login` does. */
function signedOut(login: () => Promise<unknown>): Api {
  return {
    mode: 'api',
    call: async (op: string) => {
      if (op === 'getMe') throw new ApiRequestError(401, 'unauthorized', 'Sign in first');
      if (op === 'login') return login();
      throw new ApiRequestError(404, 'not_found', `${op} not stubbed`);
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
  vi.useRealTimers();
});

const flush = () => act(async () => new Promise((r) => setTimeout(r, 10)));

async function render(a: Api) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <AuthGate api={a}>
          <p data-testid="app">app</p>
        </AuthGate>
      </QueryClientProvider>,
    );
  });
  return qc;
}

describe('AuthGate', () => {
  it('says it is connecting while control has not answered, never a blank window', async () => {
    await render(api(() => new Promise(() => {})));
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toMatch(/Connecting to control/);
    expect(host.querySelector('[data-testid="app"]')).toBeNull();
  });

  it('says control is not answering after 10 s, with Retry', async () => {
    vi.useFakeTimers();
    let calls = 0;
    await render(
      api(() => {
        calls++;
        return new Promise(() => {});
      }),
    );
    expect(host.textContent).not.toMatch(/not answering/);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/Control is not answering/);
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Retry')!;
    await act(async () => retry.click());
    await act(async () => vi.advanceTimersByTime(20));
    expect(calls).toBe(2);
  });

  it('the sign-in form is a named main region with a heading, and focuses the password', async () => {
    await render(signedOut(async () => ({ ok: true })));
    await flush();
    expect(host.querySelector('main h1')?.textContent).toMatch(/Sign in/);
    expect(host.querySelector('main form')).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector('input[type="password"]'));
  });

  it('a wrong password is announced and marks the field invalid', async () => {
    await render(
      signedOut(async () => {
        throw new ApiRequestError(401, 'unauthorized', 'Wrong password');
      }),
    );
    await flush();
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'nope');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector('form')!.requestSubmit());
    await flush();
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/Wrong password/);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(alert?.id);
  });

  it('renders the app once signed in', async () => {
    await render(api(async () => ({ kind: 'admin' })));
    await flush();
    expect(host.querySelector('[data-testid="app"]')).not.toBeNull();
  });
});
