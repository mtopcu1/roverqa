// Timeouts shared by more than one module (kept here so the modules don't import each other for a constant).

/** A reset that hangs (an app that never answers) fails like any other. */
export const APP_RESET_TIMEOUT_MS = 120_000;

/** Heartbeat interval bounds: control's `heartbeat_interval_ms` is kept within them (default 15 s). */
export const HEARTBEAT_MIN_MS = 1_000;
export const HEARTBEAT_MAX_MS = 300_000;
/** The longest stop grace the agent waits for before it kills the brain (default `stop_grace_ms` is 60 s). */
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

/** Resolves after a stop grace from control, bounded like every other duration from control. */
export const graceElapsed = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, boundedMs(ms, 0, MAX_STOP_GRACE_MS)).unref());
