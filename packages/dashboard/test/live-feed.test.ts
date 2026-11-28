// The live feed when its EventSource closes for good (a 401 after the session expired, a 502 from a proxy): the
// dashboard says so and reconnects, instead of silently showing a feed that no longer updates.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpApi, type LiveStatus } from '../src/data/api.js';

class FakeEventSource {
  static all: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: unknown = null;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.all.push(this);
  }
  addEventListener() {}
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  fail(closed: boolean) {
    this.readyState = closed ? 2 : 0;
    this.onerror?.();
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  FakeEventSource.all = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

function setup(meStatus: () => number) {
  const fetch = vi.fn(async () =>
    meStatus() === 200
      ? json(200, { authenticated: true })
      : json(meStatus(), { error: { code: 'unauthorized', message: 'login required' } }),
  );
  const api = createHttpApi({ fetch: fetch as never, eventSource: (url) => new FakeEventSource(url) as never });
  const seen: LiveStatus[] = [];
  api.liveStatus!.subscribe((s) => seen.push(s));
  const stop = api.subscribe('prj_taskboard', () => {});
  return { api, seen, stop, fetch };
}

describe('live feed status', () => {
  it('a feed closed by a proxy error says so and reconnects with backoff', async () => {
    const { api, stop } = setup(() => 200);
    FakeEventSource.all[0]!.open();
    expect(api.liveStatus!.get().state).toBe('open');
    FakeEventSource.all[0]!.fail(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(api.liveStatus!.get()).toMatchObject({ state: 'down', retry_in_ms: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeEventSource.all).toHaveLength(2);
    FakeEventSource.all[1]!.open();
    expect(api.liveStatus!.get().state).toBe('open');
    stop();
    expect(FakeEventSource.all[1]!.closed).toBe(true);
  });

  it('a feed closed because the session ended reports signed_out and does not retry', async () => {
    const { api } = setup(() => 401);
    FakeEventSource.all[0]!.open();
    FakeEventSource.all[0]!.fail(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.liveStatus!.get().state).toBe('signed_out');
    expect(FakeEventSource.all).toHaveLength(1);
  });

  it("the browser's own retry (still connecting) is only 'connecting', not down", async () => {
    const { api } = setup(() => 200);
    FakeEventSource.all[0]!.open();
    FakeEventSource.all[0]!.fail(false);
    expect(api.liveStatus!.get().state).toBe('connecting');
    FakeEventSource.all[0]!.open();
    expect(api.liveStatus!.get().state).toBe('open');
  });
});
