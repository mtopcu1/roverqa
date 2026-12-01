// The hands: one module that locates, acts, captures (masked), settles and measures, for the explorer (host/act.ts)
// and the replayer (repro/runner.ts) alike, so a replay measures exactly like discovery (docs/reference/exploration.md#hands).
//
// Two layers:
// - the browser port (`BrowserPort`, today `Hands` in runtime/hands.ts): the raw browser, one call per Midscene or
//   Playwright operation; BrowserHands is the web implementation, test fakes implement it too;
// - the hands (`Hands` below): everything both callers must do the same way on top of the port: credential masking,
//   locating with a retry, the settle wait, the first look, the grace poll and the response time.
//
// Callers judge (did the act do what it was meant to? is the symptom there?); the hands only perform and measure.
import type { ImageRef, Rect, ReplayAction, ResponseTiming, SetupAction } from '@roverqa/shared';
import type { BrowserAction } from '../explore/actions.js';
import type { ActOutcome, Hands as BrowserPort, ScrollAmount, ScrollDirection, VisionCallStats } from '../runtime/hands.js';

export { replayEntry } from '../runtime/browser.js';
export { inputMoment, type WatchOptions, type WatchResult, watchForChange } from '../runtime/response-probe.js';
export type { BrowserPort };

/** A masked viewport screenshot: typed credential fields blurred (masking/fields.ts), `ref.masked` says if any were. */
export interface Shot {
  png: Buffer;
  ref: ImageRef;
}

/** A shot that was stored as a blob, and how long taking it took (wall clock). */
export interface Frame extends Shot {
  ms: number;
}

/** Where a content description was found on the screen. */
export interface Located {
  center: [number, number];
  rect: Rect | null;
}

/** One input. Every kind goes through the same credential seam and the same timing. */
export type Action =
  /** Midscene plans and performs it (aiAct). `deepLocate`: the retry mode, every target cropped and located again. */
  | { kind: 'instruction'; text: string; deepLocate?: boolean }
  /**
   * A recorded atomic action, replayed without a model plan. With a `locate_prompt` its target is located first (at
   * most `locateWithinMs`, a list that is still loading); never at the recorded position.
   */
  | { kind: 'recorded'; action: ReplayAction; locateWithinMs: number }
  /** Recorded Midscene flow entries (route_to). `fallback`: the instruction planned once when an entry can't run. */
  | { kind: 'flow'; entries: Record<string, unknown>[]; fallback: string | null }
  /** Browser-level actions Midscene can't do. */
  | { kind: 'browser'; action: BrowserAction | 'reload' }
  | { kind: 'scroll'; direction: ScrollDirection; amount: ScrollAmount };

/** What an act did, on the hands' clock. */
export interface ActResult {
  /** Midscene's outcome (sub-steps, tokens), or one built for a browser action; null for a recorded action. */
  outcome: ActOutcome | null;
  /** Why the act couldn't run (a recorded target not found, a failed act); null when it ran. */
  error: string | null;
  startedAt: number;
  /** The input moment: response times count from here. Never before a locate. */
  inputAt: number;
  returnedAt: number;
  /** Where a recorded action's target was found. */
  located: Located | null;
}

/** The grace poll: when it starts, how long it lasts, how often it looks. */
export interface WatchSpec {
  /** The screen before the input; a frame that differs from it (pixel diff) is a change. */
  before: Buffer;
  /** Response times count from here: the input moment. */
  zero: number;
  /** The grace period runs from here (at or after `zero`). */
  windowStart: number;
  graceMs: number;
  checkMs: number;
  /** Look before the first wait, or wait one check first (the caller already looked once). */
  lookFirst: boolean;
}

/** The grace poll's result. */
export interface Watched {
  /** The first frame that changed, or null when none did within the grace period. */
  changed: Shot | null;
  /** The last frame that still showed no change. */
  quiet: Shot | null;
  /** ms from `zero` to the changed frame. */
  responseMs: number | null;
}

/** How a screen came to rest after an input (phase 1, step 5). */
export interface SettleSpec {
  /** The screen counts as settled once it has not changed for this long. Default 500 ms. */
  quietMs: number;
  /** Give up after this long from the input: `not_settled`. */
  timeoutMs: number;
  checkMs: number;
}

/**
 * The settle result: when the screen first reacted and when it came to rest, both from the input. Volatile regions
 * (a clock, a spinner that never stops) make a screen `not_settled`; masking them is the engine's job, not this one.
 */
export interface Settled {
  outcome: 'settled' | 'not_settled' | 'no_change';
  /** ms from the input to the first visible change; null without one. */
  firstReactionMs: number | null;
  /** ms from the input to the last change before the quiet window; null unless `settled`. */
  settledMs: number | null;
  quietMs: number;
  /** The last frame looked at. */
  frame: Shot;
}

/** The hands both the explorer and the replayer use. Implementations own masking, settle, capture and timing. */
export interface Hands {
  readonly viewport: { width: number; height: number };
  /** The port behind the credential seam (for the brain-guided repro, which drives the same browser). */
  readonly port: BrowserPort;
  /** Locate a content description, looking again within `withinMs`. Null when it isn't there. */
  locate(prompt: string, o?: { withinMs?: number }): Promise<Located | null>;
  act(a: Action, o: { timeoutMs: number }): Promise<ActResult>;
  /** A masked screenshot; `store` keeps it as a blob. */
  capture(o?: { store?: boolean }): Promise<Frame>;
  /** Store a shot taken earlier without storing. */
  store(shot: Shot): void;
  /** The first look after an act: wait the settle time, then capture (stored). */
  look(settleMs: number): Promise<Frame>;
  /** The grace poll: watch the screen until it changes or the grace period has passed. */
  watch(spec: WatchSpec): Promise<Watched>;
  /** After a change: watch until the screen has been quiet for `quietMs`, or `timeoutMs` from the input have passed. */
  settle(from: { zero: number; firstReactionMs: number | null; frame: Shot }, spec: SettleSpec): Promise<Settled>;
  /** A response timing with this host's load. */
  timing(t: Omit<ResponseTiming, 'host_load'>): ResponseTiming;
  /** Is this act timed and retried? Not a hover, Escape or wait (may be invisible), not a browser action. */
  isTimed(instruction: string, browser: BrowserAction | null): boolean;
  /** Repro setup actions (wait, reload, scroll, act), performed as described. Returns an error, or null. */
  setup(a: SetupAction, o: { actMs: number; isStopped?: () => boolean }): Promise<string | null>;
  stats(): VisionCallStats;
  /** Close the browser, waiting at most `ms` (runtime/hands.ts closeWithin). Never throws. */
  close(ms?: number, log?: (msg: string) => void): Promise<void>;
}
