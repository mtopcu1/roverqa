// The hands: one module that locates, acts, captures (masked), settles and measures, for the explorer (host/act.ts)
// and the replayer (repro/runner.ts) alike, so a replay measures exactly like discovery (docs/reference/exploration.md#hands).
//
// Two layers:
// - the browser port (`BrowserPort`, port.ts): the raw browser, one call per Midscene or Playwright operation;
//   BrowserHands (browser.ts) is the web implementation, test fakes implement it too;
// - the hands (`Hands` below, SharedHands in hands.ts): everything both callers must do the same way on top of the
//   port: credential masking, locating with a retry, the settle wait, the first look, the grace poll and the
//   response time.
//
// Callers judge (did the act do what it was meant to? is the symptom there?); the hands only perform and measure.

export { type Reaction, type TryRun, tryInputs } from './act-inputs.js';
export { baselineMsFromEnv, DEFAULT_BASELINE_MS } from './baseline.js';
export { BrowserHands, replayEntry } from './browser.js';
export { actionFact, type FactInput, type FactSink, factAction } from './fact.js';
export { type ClickAgain, type ClickTarget, POINTER, SharedHands, type SharedHandsDeps } from './hands.js';
export {
  type DirectCall,
  directInput,
  type InputCause,
  type InputDraft,
  type InputEnvironment,
  InputRecorder,
  type InputRecorderOptions,
  inputKindOf,
  noneWithin,
  notWatched,
  type OpenAct,
  reactedAfter,
} from './inputs.js';
export { type ActOptions, type ActOutcome, type BrowserPort, closeWithin, type LocateOptions } from './port.js';
export { inputMoment, SETTLE_QUIET_MS, type WatchOptions, type WatchResult, waitForQuiet, watchForChange } from './probe.js';
export { type Observed, type ObservedInput, ReactionWatch, type ReactionWatchOptions } from './reaction.js';
export { asReplayDriver, parseScrollInstruction, type ReplayDriver } from './recorded.js';
export { SAME_SCREEN_PHASH_DISTANCE, sameScreen } from './screen.js';
export { type BrowserAction, browserActionOf, mayBeInvisible, secondClickTarget } from './timed.js';
export * from './types.js';
