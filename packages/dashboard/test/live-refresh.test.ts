// @vitest-environment happy-dom
// Live events during a big run: the views they make stale refetch together, at most once a second each, and only in a
// visible tab. Counts the requests an Overview-like set of views sends to control while a 60-agent run streams events.
import { type Finding, type Job, LIVE_EVENT_TYPES, type LiveEvent, type OperationId } from '@roverqa/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../src/data/api.js';
import { AFFECTS, LIVE_AFFECTS } from '../src/data/freshness.js';
import { applyLiveEvent, qk, subscribeLive } from '../src/data/hooks.js';

// Payloads are applied as they come (the HTTP client validated them), so only the fields read here matter.
const job0 = { id: 'job_0000', status: 'running' } as unknown as Job;
const finding0 = { id: 'fnd_0001', project_id: 'prj_1' } as unknown as Finding;
const AGENTS = 60;
const jobIds = Array.from({ length: AGENTS }, (_, i) => `job_${String(i).padStart(4, '0')}`);

/** A fake control: counts requests per operation and answers at once (or, for the ops in `hang`, only the first time). */
function countingApi(hang: ReadonlySet<OperationId> = new Set()) {
  const calls = new Map<string, number>();
  const answered = new Set<string>();
  let emit: (e: LiveEvent) => void = () => {};
  const api = {
    mode: 'api',
    call: (op: OperationId, args?: { params?: { job_id?: string } }) => {
      const n = (calls.get(op) ?? 0) + 1;
      calls.set(op, n);
      if (hang.has(op) && (n > 1 || answered.has(op))) return new Promise(() => {});
      answered.add(op);
      if (op === 'getJob') return Promise.resolve({ ...job0, id: args?.params?.job_id });
      return Promise.resolve([]);
    },
    blobUrl: () => '',
    subscribe: (_p: string, onEvent: (e: LiveEvent) => void) => {
      emit = onEvent;
      return () => {};
    },
    now: () => Date.now(),
  } as unknown as Api;
  const total = () => [...calls.values()].reduce((a, b) => a + b, 0);
  return { api, calls, total, emit: (e: LiveEvent) => emit(e), reset: () => calls.clear() };
}

/** Mount the queries Overview keeps on screen during a run: one job and one session list per busy agent, and the rest. */
function mountOverview(qc: QueryClient, api: Api) {
  const keys: (readonly unknown[])[] = [
    qk('listFindings', { params: { project_id: 'prj_1' }, query: { limit: 500 } }),
    qk('getMap', { params: { project_id: 'prj_1' } }),
    qk('getUsageSummary', { query: { from: 'a', to: 'b', bucket: 'day' } }),
    qk('listAgents', {}),
    qk('getRun', { params: { run_id: 'run_1' } }),
    qk('getPipeline', { params: { project_id: 'prj_1' } }),
    ...jobIds.flatMap((id) => [qk('getJob', { params: { job_id: id } }), qk('listJobSessions', { params: { job_id: id } })]),
  ];
  const unsubs = keys.map((queryKey) =>
    new QueryObserver(qc, {
      queryKey,
      queryFn: () => api.call(queryKey[0] as OperationId, queryKey[1] as never),
      staleTime: 10_000,
    }).subscribe(() => {}),
  );
  return () => {
    for (const u of unsubs) u();
  };
}

/** One second of a 60-agent run at a step per 5 s: 24 map, 12 usage, 5 finding and 1 job event, spread over 10 ticks. */
async function oneSecondOfEvents(emit: (e: LiveEvent) => void, second: number) {
  const perTick: LiveEvent[][] = Array.from({ length: 10 }, () => []);
  for (let i = 0; i < 24; i++) perTick[i % 10]!.push({ type: 'map.updated', map_version: second * 100 + i });
  for (let i = 0; i < 12; i++) perTick[i % 10]!.push({ type: 'usage.recorded', records: [] });
  for (let i = 0; i < 5; i++) perTick[(i * 2) % 10]!.push({ type: 'finding.updated', finding: finding0 });
  perTick[5]!.push({ type: 'job.updated', job: { ...job0, id: jobIds[second % AGENTS]! } });
  for (const events of perTick) {
    for (const e of events) emit(e);
    await vi.advanceTimersByTimeAsync(100);
  }
}

let visibility: DocumentVisibilityState = 'visible';
beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setup(hang?: ReadonlySet<OperationId>) {
  const fake = countingApi(hang);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const unmount = mountOverview(qc, fake.api);
  const stop = subscribeLive(fake.api, 'prj_1', qc);
  await vi.advanceTimersByTimeAsync(0);
  fake.reset();
  return {
    ...fake,
    qc,
    done: () => {
      stop();
      unmount();
      qc.clear();
    },
  };
}

describe('live refresh under load', () => {
  it('sends at most one request per view per second while a 60-agent run streams events', async () => {
    const t = await setup();
    for (let s = 0; s < 10; s++) await oneSecondOfEvents(t.emit, s);
    await vi.advanceTimersByTimeAsync(1000);
    // 10 s of events: each view on screen refetched at most once a second, the 7-day usage summary not at all yet.
    expect(t.total() / 10).toBeLessThanOrEqual(8);
    for (const op of ['getMap', 'listFindings', 'getPipeline', 'getRun', 'listAgents'] as const)
      expect(t.calls.get(op) ?? 0).toBeLessThanOrEqual(11);
    expect(t.calls.get('getUsageSummary') ?? 0).toBe(0);
    // job.updated carries the job: no job is fetched again, and only the event's job's sessions are.
    expect(t.calls.get('getJob') ?? 0).toBe(0);
    expect(t.calls.get('listJobSessions') ?? 0).toBeLessThanOrEqual(10);
    t.done();
  });

  it('refreshes the usage summary at most every 30 s', async () => {
    const t = await setup();
    for (let s = 0; s < 61; s++) await oneSecondOfEvents(t.emit, s);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.calls.get('getUsageSummary')).toBeGreaterThanOrEqual(1);
    expect(t.calls.get('getUsageSummary')).toBeLessThanOrEqual(3);
    t.done();
  });

  it('a hidden tab sends nothing, and refreshes each stale view once when shown again', async () => {
    const t = await setup();
    visibility = 'hidden';
    for (let s = 0; s < 5; s++) await oneSecondOfEvents(t.emit, s);
    expect(t.total()).toBe(0);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.get('getMap')).toBe(1);
    expect(t.calls.get('listFindings')).toBe(1);
    t.done();
  });

  it('keeps a slow refetch running instead of restarting it on every event', async () => {
    const t = await setup(new Set(['getMap']));
    for (let s = 0; s < 5; s++) await oneSecondOfEvents(t.emit, s);
    // The map loaded, then its first refetch never answers: later events start no second request beside it.
    expect(t.calls.get('getMap')).toBe(1);
    t.done();
  });
});

describe('live-event freshness table', () => {
  it('has an entry for every live event in the contract', () => {
    expect(Object.keys(LIVE_AFFECTS).sort()).toEqual([...LIVE_EVENT_TYPES].sort());
  });

  it('a finding control moved refreshes what the user moving it refreshes, the project (known limits) included', () => {
    expect([...LIVE_AFFECTS['finding.updated']].sort()).toEqual([...AFFECTS.findingAction].sort());
    const qc = new QueryClient();
    qc.setQueryData(qk('getProject', { params: { project_id: 'prj_1' } }), { id: 'prj_1' });
    applyLiveEvent(qc, { type: 'finding.updated', finding: finding0 });
    expect(qc.getQueryState(qk('getProject', { params: { project_id: 'prj_1' } }))!.isInvalidated).toBe(true);
  });

  it('a map change refreshes the same views as a correction, observations included', () => {
    expect([...LIVE_AFFECTS['map.updated']].sort()).toEqual([...AFFECTS.createCorrection].sort());
    expect(LIVE_AFFECTS['map.updated']).toContain('listObservations');
  });

  it('job.updated writes the job in place and leaves other jobs alone', () => {
    const qc = new QueryClient();
    const mine = qk('getJob', { params: { job_id: jobIds[0]! } });
    const other = qk('getJob', { params: { job_id: jobIds[1]! } });
    qc.setQueryData(mine, { ...job0, id: jobIds[0] });
    qc.setQueryData(other, { ...job0, id: jobIds[1] });
    const updated = { ...job0, id: jobIds[0]!, status: 'done' };
    applyLiveEvent(qc, { type: 'job.updated', job: updated as Job });
    expect(qc.getQueryData(mine)).toEqual(updated);
    expect(qc.getQueryState(other)!.isInvalidated).toBe(false);
  });
});
