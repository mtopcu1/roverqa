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

  it('renders the app once signed in', async () => {
    await render(api(async () => ({ kind: 'admin' })));
    await flush();
    expect(host.querySelector('[data-testid="app"]')).not.toBeNull();
  });
});
