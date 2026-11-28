// @vitest-environment happy-dom
// The "Live updates paused" note names the fix, not only the cause: while the feed is down, say what to check.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Api } from '../src/data/api.js';
import { ApiProvider, LiveBridge } from '../src/data/hooks.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let setLive: ((live: boolean) => void) | undefined;
beforeEach(() => {
  setLive = undefined;
});
const api = {
  mode: 'api',
  call: async (op: string) => (op === 'listProjects' ? [{ id: 'prj_taskboard', name: 'TaskBoard' }] : {}),
  blobUrl: () => '',
  subscribe: (_p: string, _e: unknown, _r: unknown, onLive?: (live: boolean) => void) => {
    setLive = onLive;
    return () => {};
  },
  now: () => Date.now(),
} as unknown as Api;

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <ApiProvider api={api}>
          <LiveBridge />
        </ApiProvider>
      </QueryClientProvider>,
    );
  });
  // The project id comes from `listProjects`; the feed is subscribed once it is known.
  for (let i = 0; i < 20 && !setLive; i++) await act(() => new Promise((r) => setTimeout(r, 5)));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const note = () => host.querySelector('[data-testid="live-paused"]');

describe('live feed note', () => {
  it('says what to check while the feed is down, and goes away when it is back', async () => {
    expect(note()).toBeNull();
    await act(async () => setLive?.(false));
    expect(note()?.textContent).toContain('Live updates paused');
    expect(note()?.textContent).toContain('check that control is running');
    await act(async () => setLive?.(true));
    expect(note()).toBeNull();
  });
});
