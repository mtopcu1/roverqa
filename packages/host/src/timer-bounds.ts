// Durations from control, kept within the shared bounds before they reach a timer (see decision H14).
import { boundedMs, HEARTBEAT_MAX_MS, HEARTBEAT_MIN_MS, type HostRuntimeConfig, MAX_STOP_GRACE_MS } from '@roverqa/shared';

/** Control's runtime config with the heartbeat interval kept within bounds. */
export const withBoundedHeartbeat = (c: HostRuntimeConfig): HostRuntimeConfig => ({
  ...c,
  heartbeat_interval_ms: boundedMs(c.heartbeat_interval_ms, HEARTBEAT_MIN_MS, HEARTBEAT_MAX_MS),
});

/** A stop grace from control (`agents.stop`), kept within [0, MAX_STOP_GRACE_MS]. */
export const boundedGrace = (ms: number): number => boundedMs(ms, 0, MAX_STOP_GRACE_MS);

/** Rejects with `message` after `ms`; `p` goes on (and its rejection stays handled). */
export function withDeadline<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(0, ms));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}
