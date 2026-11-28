// @vitest-environment happy-dom
// The live-feed banner: shown while the feed is down (with the retry time), gone when it is open again; a feed that
// closed because the session ended re-checks who is signed in, so the sign-in form comes back.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api, LiveStatus } from '../src/data/api.js';
import { ApiProvider, LiveBridge } from '../src/data/hooks.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let status: LiveStatus;
const listeners = new Set<(s: LiveStatus) => void>();
const setStatus = (s: LiveStatus) => {
  status = s;
  for (const l of listeners) l(s);
};
const api = {
  mode: 'api',
  call: async (op: string) => (op === 'listProjects' ? [{ id: 'prj_taskboard', name: 'TaskBoard' }] : {}),
  blobUrl: () => '',
  subscribe: () => () => {},
  now: () => Date.now(),
  liveStatus: {
    get: () => status,
    subscribe: (l: (s: LiveStatus) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  },
} as unknown as Api;

let host: HTMLDivElement;
let root: Root;
let qc: QueryClient;
beforeEach(async () => {
  status = { state: 'open', retry_in_ms: null };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <LiveBridge />
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const banner = () => host.querySelector('[data-testid="live-banner"]');

describe('live feed banner', () => {
  it('says the feed is down and when it retries, and goes away when it is back', async () => {
    expect(banner()).toBeNull();
    await act(async () => setStatus({ state: 'down', retry_in_ms: 4000 }));
    expect(banner()?.textContent).toContain('Live updates paused');
    expect(banner()?.textContent).toContain('4 s');
    await act(async () => setStatus({ state: 'open', retry_in_ms: null }));
    expect(banner()).toBeNull();
  });

  it('re-checks the session when the feed closed because the session ended', async () => {
    qc.setQueryData(['getMe', {}], { authenticated: true });
    await act(async () => setStatus({ state: 'signed_out', retry_in_ms: null }));
    expect(qc.getQueryState(['getMe', {}])?.isInvalidated).toBe(true);
  });
});
