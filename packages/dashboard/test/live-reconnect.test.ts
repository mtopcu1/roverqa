// The live feed comes back by itself when the browser gives up on it, and says while it is down.
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpApi } from '../src/data/api.js';
import { subscribeLive } from '../src/data/hooks.js';

/** A stand-in EventSource: the test fires `ready` and `error` by hand. */
class FakeSource {
  readyState = 0;
  closed = false;
  onmessage: ((m: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  listeners = new Map<string, (m: MessageEvent) => void>();
  addEventListener(t: string, h: (m: MessageEvent) => void) {
    this.listeners.set(t, h);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  ready() {
    this.readyState = 1;
    this.listeners.get('ready')?.({ data: JSON.stringify({ map_version: 1 }) } as MessageEvent);
  }
  /** The connection fails. `gaveUp`: the browser closed it for good (a non-200 answer on reconnect). */
  fail(gaveUp: boolean) {
    this.readyState = gaveUp ? 2 : 0;
    this.onerror?.();
  }
}

let sources: FakeSource[];
const api = () =>
  createHttpApi({
    eventSource: () => {
      const s = new FakeSource();
      sources.push(s);
      return s as unknown as EventSource;
    },
  });

beforeEach(() => {
  sources = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('live feed reconnect', () => {
  it('opens a new stream when the browser gives up, then refreshes the views', () => {
    const qc = new QueryClient();
    qc.setQueryData(['sessionSteps', 'ses_1'], []);
    subscribeLive(api(), 'prj_1', qc);
    sources[0]!.ready();
    sources[0]!.fail(true);
    expect(sources).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    expect(sources).toHaveLength(2);
    expect(sources[0]!.closed).toBe(true);
    sources[1]!.ready();
    expect(qc.getQueryState(['sessionSteps', 'ses_1'])!.isInvalidated).toBe(true);
  });

  it('waits longer after each failed reopen, up to 30 s', () => {
    subscribeLive(api(), 'prj_1', new QueryClient());
    sources[0]!.fail(true);
    vi.advanceTimersByTime(1_000);
    expect(sources).toHaveLength(2);
    sources[1]!.fail(true);
    vi.advanceTimersByTime(1_000);
    expect(sources).toHaveLength(2);
    vi.advanceTimersByTime(1_000);
    expect(sources).toHaveLength(3);
  });

  it('leaves the browser to retry a stream it has not given up on', () => {
    subscribeLive(api(), 'prj_1', new QueryClient());
    sources[0]!.fail(false);
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(1);
  });

  it('reports when live updates pause and resume', () => {
    const states: boolean[] = [];
    subscribeLive(api(), 'prj_1', new QueryClient(), (live) => states.push(live));
    sources[0]!.ready();
    sources[0]!.fail(false);
    sources[0]!.ready();
    expect(states).toEqual([true, false, true]);
  });

  it('stops reopening after unsubscribe', () => {
    const stop = subscribeLive(api(), 'prj_1', new QueryClient());
    sources[0]!.fail(true);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(sources).toHaveLength(1);
  });
});
