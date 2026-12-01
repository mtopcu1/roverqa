// One response probe for discovery (SessionHost.act) and repro (ReproRunner): how long the screen took to react to
// an input, counted from the input (docs/findings.md#slow-response-and-no-reaction). Both callers watch the screen
// the same way: a local pixel diff against the screen before the input every GRACE_CHECK_MS, no vision calls.
import { GRACE_CHECK_MS } from '@roverqa/shared';
import type { ActOutcome } from './port.js';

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

/** How long the screen must stay still to count as settled, by default (the engine masks volatile regions later). */
export const SETTLE_QUIET_MS = 500;

export interface QuietOptions<F> {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  frame: () => Promise<F>;
  /** Did the screen change between these two frames? */
  differ: (a: F, b: F) => boolean;
  /** The latest changed frame (the first reaction, or the first look) and when it was taken. */
  last: F;
  lastAt: number;
  /** When the screen last changed, at or before `lastAt` (a watch saw it earlier); default `lastAt`. */
  changedAt?: number;
  /** Stop looking here: the end of the grace period. */
  deadline: number;
  quietMs: number;
  checkMs: number;
}

export interface QuietResult<F> {
  /** `settled`: no change for `quietMs`; `not_settled`: still changing at the deadline. */
  settled: boolean;
  /** The frame the screen rested on (settled), or the last one taken (not settled). */
  frame: F;
  /** When that frame was taken. */
  at: number;
}

/** After a first reaction: watch until nothing changes for `quietMs`, or the deadline has passed. */
export async function waitForQuiet<F>(o: QuietOptions<F>): Promise<QuietResult<F>> {
  let last = o.last;
  let lastAt = o.lastAt;
  let changedAt = Math.min(o.changedAt ?? o.lastAt, o.lastAt);
  for (;;) {
    const now = o.now();
    if (now - changedAt >= o.quietMs) return { settled: true, frame: last, at: changedAt };
    if (now >= o.deadline) return { settled: false, frame: last, at: lastAt };
    await o.sleep(Math.max(1, Math.min(o.checkMs, changedAt + o.quietMs - now, Math.max(1, o.deadline - now))));
    const f = await o.frame();
    const t = o.now();
    if (o.differ(last, f)) changedAt = t;
    last = f;
    lastAt = t;
  }
}
