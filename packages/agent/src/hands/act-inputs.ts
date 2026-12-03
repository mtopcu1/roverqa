// The inputs of one try of an act (hands/inputs.ts): every device action the try made becomes one input draft, with
// the screen right before it, the screen it left, and how the screen reacted to that one action.
//
// - The device actions are the ones the port reported as they reached the page (the reaction watch); a port that
//   reports none leaves the finished action sub-steps of the act's dump.
// - Inside a try the screen before an input is the screen the input before it left. The watch took that frame.
// - Nothing here reads an instruction: what ran is the device action's name, where it went is what the device said.
import type { InputReaction, SubStep } from '@roverqa/shared';
import { type InputCause, type InputDraft, noneWithin, notWatched, reactedAfter } from './inputs.js';
import type { Observed, ObservedInput } from './reaction.js';
import { NOT_INPUT } from './timed.js';
import type { Shot } from './types.js';

/** One watched device action with the sub-step that describes it. */
interface Matched {
  /** Position of the sub-step in the act's sub-steps. */
  at: number;
  step: SubStep;
}

/**
 * Each watched device action with its sub-step: the act's action sub-steps from `from` on (no Sleep / Finished /
 * Assert), matched in order. Null when they don't line up (a different count, or a name the port reported that the
 * sub-step doesn't carry): no sub-step is guessed for an input then.
 */
export function matchInputs(each: readonly ObservedInput[], substeps: readonly SubStep[], from: number): Matched[] | null {
  const steps = substeps.flatMap((s, at) =>
    at >= from && s.kind === 'action' && !NOT_INPUT.has(s.action_type ?? '') ? [{ step: s, at }] : [],
  );
  if (steps.length !== each.length) return null;
  const named = each.every((e, i) => e.name === null || e.name === steps[i]?.step.action_type);
  return named ? steps : null;
}

/** How the screen reacted to one input: its first reaction and when it came to rest. */
export interface Reaction {
  first: InputReaction;
  settled: InputReaction;
}

/** One try of an act: its sub-steps, what the watch saw of its inputs, and the frames around it. */
export interface TryRun {
  /** The act's sub-steps, and where this try's begin and end in them. */
  substeps: readonly SubStep[];
  from: number;
  to: number;
  observed: Observed | null;
  /** Inputs that reached the page before the try's own (a recorded flow that broke): no sub-step describes them. */
  lead?: readonly ObservedInput[];
  /** The screen before the try and the screen it ended on. */
  before: Shot;
  after: Shot;
  /** The moment of the try's last input (the hands' clock). */
  inputAt: number;
  /** How the screen reacted to the try's last input, measured by the act. */
  last: Reaction;
  /** The try's last input was watched for this long. */
  watchedMs: number;
  /** Why input `k` of the try ran. */
  cause: (k: number) => InputCause;
}

export interface TryRules {
  graceMs: number;
  quietMs: number;
  /** Did the screen change between two frames (the hands' pixel rule)? */
  changed: (a: Buffer, b: Buffer) => boolean;
  /** A frame the watch took before the sub-step at `index`, masked like every frame that leaves the agent. */
  frame: (index: number, png: Buffer) => Shot;
}

interface Device {
  name: string | null;
  step: SubStep | null;
  /** The sub-step's position in the act (for the mask); the try's end when the input has no sub-step. */
  index: number;
  inputAt: number;
  before: Buffer | null;
  firstReactionAt: number | null;
  lastChangeAt: number | null;
  /** An input of a flow that broke before the try's own inputs: the try's clock does not start at it. */
  lead: boolean;
}

const watchedDevice = (e: ObservedInput, step: SubStep | null, index: number, lead = false): Device => ({
  lead,
  name: e.name ?? step?.action_type ?? null,
  step,
  index,
  inputAt: e.inputAt,
  before: e.before,
  firstReactionAt: e.firstReactionAt,
  lastChangeAt: e.lastChangeAt ?? null,
});

/** The device actions of a try, in order. */
function devices(t: TryRun): Device[] {
  const lead = (t.lead ?? []).map((e) => watchedDevice(e, null, t.from, true));
  return [...lead, ...own(t)];
}

/** The try's own device actions. */
function own(t: TryRun): Device[] {
  const each = t.observed?.each ?? [];
  if (each.length) {
    const matched = matchInputs(each, t.substeps.slice(0, t.to), t.from);
    return each.map((e, k) => watchedDevice(e, matched?.[k]?.step ?? null, matched?.[k]?.at ?? t.to));
  }
  // Not reported by the port: the actions the dump says finished. Their moments and the frames between them are unknown.
  return t.substeps.flatMap((s, at) =>
    at >= t.from && at < t.to && s.kind === 'action' && s.status === 'finished' && s.action_type && !NOT_INPUT.has(s.action_type)
      ? [
          {
            name: s.action_type,
            step: s,
            index: at,
            inputAt: t.inputAt,
            before: null,
            firstReactionAt: null,
            lastChangeAt: null,
            lead: false,
          },
        ]
      : [],
  );
}

const SCROLL_SIGN = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] } as const;

/** How the screen reacted to an input that another input followed at `nextAt`. */
function reactionBefore(d: Device, nextAt: number, changed: boolean, rules: TryRules): Reaction {
  const until = Math.max(0, nextAt - d.inputAt);
  if (d.firstReactionAt === null) {
    // The watch saw nothing. A screen that differs all the same changed while nobody looked: at most the time between.
    if (changed) return { first: reactedAfter(until, true), settled: reactedAfter(until, true) };
    // No frame of the watch for this input: nobody watched it.
    if (d.before === null)
      return {
        first: notWatched('no frame was taken as the input reached the page'),
        settled: notWatched('no frame was taken as the input reached the page'),
      };
    const none = noneWithin(Math.min(rules.graceMs, until));
    return { first: none, settled: none };
  }
  const first = reactedAfter(d.firstReactionAt - d.inputAt, false);
  const rested = d.lastChangeAt ?? d.firstReactionAt;
  // Still for a quiet window before the next input: it came to rest. Otherwise the next input cut the watch short.
  return { first, settled: nextAt - rested >= rules.quietMs ? reactedAfter(rested - d.inputAt, false) : noneWithin(until) };
}

/** The input drafts of one try, in order. A frame nobody took stays null: such an input is sent as rejected. */
export function tryInputs(t: TryRun, rules: TryRules): InputDraft[] {
  const ds = devices(t);
  const frames: (Shot | null)[] = ds.map((d) => (d.before ? rules.frame(d.index, d.before) : null));
  // The first input starts on the screen the try began on, unless the screen changed before the input reached it.
  const first = frames[0];
  if (ds.length && (!first || !rules.changed(t.before.png, first.png))) frames[0] = t.before;
  return ds.map((d, k): InputDraft => {
    const before = frames[k] ?? null;
    const next = ds[k + 1];
    const after = next ? (frames[k + 1] ?? null) : t.after;
    const moved = before && after ? rules.changed(before.png, after.png) : false;
    let reaction: Reaction;
    if (next) reaction = reactionBefore(d, next.inputAt, moved, rules);
    // The try's own times count from its own last input: an input of the broken flow before it has its own clock.
    else if (d.lead) reaction = reactionBefore(d, t.inputAt + t.watchedMs, moved, rules);
    else if (before && !moved && t.last.first.type === 'at_most') {
      // The screen is as it was before this input: what the act saw change was the work of an earlier input.
      const none = noneWithin(t.watchedMs);
      reaction = { first: none, settled: none };
    } else reaction = t.last;
    const s = d.step;
    const sign = s?.scroll && s.scroll.distance_px !== null ? SCROLL_SIGN[s.scroll.direction] : null;
    const px = s?.scroll?.distance_px ?? 0;
    return {
      device: d.name,
      point: s?.center ?? null,
      said: s?.locate_prompt ?? null,
      text: s?.typed_text ?? null,
      key: s?.key_name ?? null,
      delta: sign ? { x: sign[0] * px, y: sign[1] * px } : null,
      before,
      after,
      reaction,
      cause: t.cause(k),
      at: d.inputAt,
    };
  });
}
