// One response probe for discovery (SessionHost.act) and repro (ReproRunner): how long the screen took to react to
// an input, counted from the input (docs/findings.md#slow-response-and-no-reaction). Both callers watch the screen
// the same way: a local pixel diff against the screen before the input every GRACE_CHECK_MS, no vision calls.
import { GRACE_CHECK_MS } from '@roverqa/shared';
import type { ActOutcome } from './hands.js';

/**
 * The input moment of an act on the caller's clock. A Midscene act plans first, then acts, then waits on its own
 * (`waitAfterAction`, navigation and network idle) before it returns: a response delayed by the network is over by
 * then. The dump times every sub-step on the wall clock, so the last action's start is `actReturned` minus the time
 * from that start to the end of the act's last sub-step. Clamped to [actStart, actReturned]; an act without a timed
 * action (no dump) counts from `actReturned`.
 */
export function inputMoment(outcome: Pick<ActOutcome, 'mapped'>, actStart: number, actReturned: number): number {
  const subs = outcome.mapped.substeps;
  const action = subs.findLast((s) => s.kind === 'action' && s.status === 'finished');
  const startedAt = action ? Date.parse(action.started_at) : Number.NaN;
  if (!Number.isFinite(startedAt)) return actReturned;
  let end = startedAt;
  for (const s of subs) {
    const t = Date.parse(s.started_at);
    if (Number.isFinite(t)) end = Math.max(end, t + s.duration_ms);
  }
  return Math.min(actReturned, Math.max(actStart, actReturned - (end - startedAt)));
}

export interface WatchOptions<F> {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Take a frame. */
  frame: () => Promise<F>;
  /** Does this frame differ from the screen before the input? */
  changed: (frame: F) => boolean;
  /** Response times count from here: the input moment. */
  zero: number;
  /** The grace period runs from here (at or after `zero`). */
  windowStart: number;
  graceMs: number;
  /** Default GRACE_CHECK_MS. */
  checkMs?: number;
  /** Look before the first wait (true), or wait one check first (the caller already looked once). */
  lookFirst: boolean;
}

export interface WatchResult<F> {
  /** The first frame that changed, or null when none did within the grace period. */
  changed: F | null;
  /** The last frame that still showed no change. */
  quiet: F | null;
  /** ms from `zero` to the frame that changed. */
  responseMs: number | null;
}

/** Watch the screen until it changes or the grace period has passed. */
export async function watchForChange<F>(o: WatchOptions<F>): Promise<WatchResult<F>> {
  const checkMs = o.checkMs ?? GRACE_CHECK_MS;
  let quiet: F | null = null;
  let look = o.lookFirst;
  for (;;) {
    if (!look) {
      const elapsed = o.now() - o.windowStart;
      if (elapsed >= o.graceMs) return { changed: null, quiet, responseMs: null };
      await o.sleep(Math.min(checkMs, o.graceMs - elapsed));
    }
    look = false;
    const f = await o.frame();
    if (o.changed(f)) return { changed: f, quiet, responseMs: Math.max(0, Math.round(o.now() - o.zero)) };
    quiet = f;
  }
}
