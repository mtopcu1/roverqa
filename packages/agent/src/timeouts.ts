// Timeouts shared by more than one module (kept here so the modules don't import each other for a constant).
import { boundedMs, MAX_STOP_GRACE_MS } from '@roverqa/shared';

/** A reset that hangs (an app that never answers) fails like any other. */
export const APP_RESET_TIMEOUT_MS = 120_000;

/** Resolves after a stop grace from control, bounded like every other duration from control. */
export const graceElapsed = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, boundedMs(ms, 0, MAX_STOP_GRACE_MS)).unref());
