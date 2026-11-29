// Live events arrive by the dozen per second during a big run. Refetching on each one made watching a run cost as much
// as the run itself: every event cancelled and restarted the same requests. Instead, the queries live events make stale
// are collected and refreshed together once per window, so each one refetches at most once a second (the 7-day usage
// summary at most every 30 s). Only views on screen refetch: a hidden tab keeps the list and refreshes when shown.
import type { OperationId } from '@roverqa/shared';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

/** How long live events are collected before the views they touch refetch. */
const LIVE_FLUSH_MS = 1000;

/** Queries that are costly for control and change slowly enough to refresh less often than every `LIVE_FLUSH_MS`. */
const LIVE_SLOW_MS = new Map<unknown, number>(
  Object.entries({ getUsageSummary: 30_000, listUsageRecords: 10_000 } satisfies Partial<Record<OperationId, number>>),
);

export interface LiveRefresher {
  /** Mark the queries under `key` stale; they refetch with the next flush. */
  stale(key: QueryKey): void;
  /** Stop the timers and the visibility listener; nothing pending is refetched. */
  stop(): void;
}

export interface LiveRefresherOptions {
  /** Whether the page is hidden (a background tab). Default: `document.visibilityState`. */
  hidden?: () => boolean;
}

const documentHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

export function createLiveRefresher(qc: QueryClient, opts: LiveRefresherOptions = {}): LiveRefresher {
  const hidden = opts.hidden ?? documentHidden;
  // Pending keys per window length, deduplicated by their JSON form.
  const pending = new Map<number, Map<string, QueryKey>>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();

  const refresh = (keys: Map<string, QueryKey>) => {
    // Only mounted queries refetch (`refetchType: 'active'`, the default). A refetch already running is kept rather
    // than cancelled and restarted: on a slow route that restart would never let an answer through.
    for (const key of keys.values()) void qc.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
    keys.clear();
  };
  const flush = (ms: number) => {
    timers.delete(ms);
    // A hidden tab refetches nothing; the keys wait for `visibilitychange`.
    if (hidden()) return;
    const keys = pending.get(ms);
    if (keys) refresh(keys);
  };
  const onVisibility = () => {
    if (hidden()) return;
    for (const [ms, keys] of pending) if (!timers.has(ms)) refresh(keys);
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  return {
    stale(key) {
      const ms = LIVE_SLOW_MS.get(key[0]) ?? LIVE_FLUSH_MS;
      const keys = pending.get(ms) ?? new Map<string, QueryKey>();
      pending.set(ms, keys);
      keys.set(JSON.stringify(key), key);
      if (!timers.has(ms))
        timers.set(
          ms,
          setTimeout(() => flush(ms), ms),
        );
    },
    stop() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      pending.clear();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
