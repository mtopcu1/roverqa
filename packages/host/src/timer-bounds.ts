// Bounds for durations that arrive from control before they reach a timer (see decision H14).
import type { HostRuntimeConfig } from '@roverqa/shared';

/** Heartbeat interval bounds: control's `heartbeat_interval_ms` is kept within them (default 15 s). */
export const HEARTBEAT_MIN_MS = 1_000;
export const HEARTBEAT_MAX_MS = 300_000;
/** The longest stop grace the host waits for before it kills an agent (default `grace_ms` is 60 s). */
export const MAX_STOP_GRACE_MS = 600_000;

/**
 * A duration from control, kept within [min, max] before it reaches a timer. A delay over 2^31 - 1 ms fires after
 * 1 ms in Node, and a tiny interval floods control. NaN takes the minimum.
 */
export function boundedMs(ms: number, min: number, max: number): number {
  if (!(ms >= min)) return min;
  if (ms > max) return max;
  return ms;
}

/** Control's runtime config with the heartbeat interval kept within bounds. */
export const withBoundedHeartbeat = (c: HostRuntimeConfig): HostRuntimeConfig => ({
  ...c,
  heartbeat_interval_ms: boundedMs(c.heartbeat_interval_ms, HEARTBEAT_MIN_MS, HEARTBEAT_MAX_MS),
});
