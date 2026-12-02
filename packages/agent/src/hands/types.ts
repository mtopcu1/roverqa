// The hands interface (hands/index.ts): what both the explorer and the replayer get from the hands.
import type { ImageRef, Rect, ReplayAction, ResponseTiming, SettleResult, SetupAction } from '@roverqa/shared';
import type { ActOutcome, BrowserPort, ScrollAmount, ScrollDirection, VisionCallStats } from './port.js';
import type { Observed, ObservedInput } from './reaction.js';
import type { BrowserAction } from './timed.js';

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
  | { kind: 'browser'; action: BrowserAction }
  | { kind: 'scroll'; direction: ScrollDirection; amount: ScrollAmount };

/** The actions Midscene runs or a browser action replaces: they always have an outcome. */
export type PlannedAction = Extract<Action, { kind: 'instruction' | 'flow' | 'browser' }>;

/** What an act did, on the hands' clock. */
export interface ActResult {
  /** Midscene's outcome (sub-steps, tokens), or one built for a browser action; null for a recorded action. */
  outcome: ActOutcome | null;
  /** Why the act couldn't run (a recorded target not found, a failed act); null when it ran. */
  error: string | null;
  startedAt: number;
  /** The input moment: response times count from here. For a recorded action, after its locate. */
  inputAt: number;
  returnedAt: number;
  /** Where a recorded action's target was found. */
  located: Located | null;
  /**
   * Typed values that did not stick (a date / time input reads back something else), taken from the port right after
   * this act. One rule for both callers: such an input was not done. A planned act fails on it (Midscene's action
   * throws `Input: …`); a recorded one goes on so the replay can still see the symptom, and a replay that saw none is
   * inconclusive, never not reproduced.
   */
  typedMismatches: string[];
  /**
   * A planned act watched from its inputs (hands/reaction.ts): the last input's moment (`inputAt` is that), and when
   * the screen first reacted to it and last changed. Null or missing: not watched (the port reports no inputs).
   */
  observed?: Observed | null;
  /**
   * The inputs of a recorded flow that broke before the planner took over (the fallback): they reached the page
   * before the inputs `observed` describes. Missing or empty: none.
   */
  prior?: ObservedInput[];
}

/** A planned act's result. */
export type PlannedResult = ActResult & { outcome: ActOutcome };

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
  /** Unmasked frames (the replayer's measurement). Default: masked. */
  raw?: boolean;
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

/** The settle wait after an act's first look or first reaction (`Hands.settle`). */
export interface SettleSpec {
  /** The input moment: times count from here. */
  zero: number;
  /** The act's after frame so far (the first look, or the first changed frame of the grace poll) and when it was taken. */
  after: Shot;
  afterAt: number;
  /** Did the screen react to the act (the after frame differs from the one before)? */
  reacted: boolean;
  /** When the first reaction was seen, when earlier than `afterAt` (watched from the input); default `afterAt`. */
  reactedAt?: number;
  /** When the screen last changed before `afterAt` (watched from the input); default `afterAt`. */
  changedAt?: number;
  /**
   * The reaction was not watched, only seen on this look after the act returned: the first reaction is then an upper
   * bound (C2 `timestamps.first_look_at`).
   */
  firstLookAt?: number | null;
  /** Stop here, settled or not: the end of the grace period. At least one quiet window after `afterAt`. */
  deadline: number;
  /** Default SETTLE_QUIET_MS. */
  quietMs?: number;
  /** Default GRACE_CHECK_MS. */
  checkMs?: number;
}

/**
 * How the screen came to rest after an act (C2 `SettleResult`), next to the grace-period timing, which it doesn't
 * change: `settled` (no change for the quiet window), `not_settled` (still changing at the deadline), `no_reaction`.
 */
export interface Settled {
  result: SettleResult;
  /** ms from the input to the first visible change; null for no reaction. */
  firstReactionMs: number | null;
  /** ms from the input to the frame the screen rested on (or the last one, not settled, or the after frame). */
  settledMs: number;
  /** That frame (masked, in memory). */
  frame: Shot;
  quietMs: number;
  /** ms from the input to the look that first showed the reaction, when it wasn't watched (an upper bound). */
  firstLookMs?: number;
}

/** The hands both the explorer and the replayer use. Implementations own masking, settle, capture and timing. */
export interface Hands {
  readonly viewport: { width: number; height: number };
  /** The port behind the credential seam (for the brain-guided repro, which drives the same browser). */
  readonly port: BrowserPort;
  /** Locate a content description, looking again within `withinMs`. Null when it isn't there. */
  locate(prompt: string, o?: { withinMs?: number }): Promise<Located | null>;
  act(a: PlannedAction, o: { timeoutMs: number }): Promise<PlannedResult>;
  act(a: Action, o: { timeoutMs: number }): Promise<ActResult>;
  /** A masked screenshot; `store` keeps it as a blob. */
  capture(o?: { store?: boolean }): Promise<Frame>;
  /** A masked screenshot kept in memory only. */
  peek(): Promise<Shot>;
  /** Store a shot taken earlier without storing. */
  store(shot: Shot): void;
  /** The first look after an act: capture (stored) once `settleMs` have passed since the input moment `from`. */
  look(settleMs: number, from: number): Promise<Frame>;
  /** The grace poll: watch the screen until it changes or the grace period has passed. */
  watch(spec: WatchSpec): Promise<Watched>;
  /** After a step: wait within the grace period until the screen is `expected` (a dHash) or changed from `before`. */
  waitForScreen(before: Buffer | null, expected: string | null): Promise<Shot>;
  /** After the first reaction: watch until the screen is still for the quiet window, or the deadline. */
  settle(spec: SettleSpec): Promise<Settled>;
  /** A response timing with this host's load. */
  timing(t: Omit<ResponseTiming, 'host_load'>): ResponseTiming;
  /** Is this act timed and retried? Not a hover, Escape or wait (may be invisible), not a browser action. */
  isTimed(instruction: string, browser: BrowserAction | null): boolean;
  /** Repro setup actions (wait, reload, scroll, act), performed as described. Returns an error, or null. */
  setup(a: SetupAction, o: { actMs: number }): Promise<string | null>;
  stats(): VisionCallStats;
  /** Typed values that did not stick since the last call (see ActResult.typedMismatches); clears them. */
  takeTypedMismatches(): string[];
  /** Close the browser, waiting at most `ms` (closeWithin). Never throws. */
  close(ms?: number, log?: (msg: string) => void): Promise<void>;
}
