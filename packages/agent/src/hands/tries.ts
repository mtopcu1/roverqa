// Intent vs fumbling (docs/reference/engine-contract.md#action-fact): one act() of the brain is one intent, but the
// act's helper (Midscene) can need several inputs to get there. It clicks a button twice when the first click seemed
// to do nothing, or opens a menu, closes it again and opens it once more. A fact of the whole act would show a working
// button and a replay would replay the fumbling. Here every input of the act is matched to its sub-step and to the
// screen right before it, and the inputs that got nowhere become retries:
//
// - an input on the same target as the next pointer input, that changed nothing up to it (`no_reaction`: the "needs
//   two clicks" signal, which the brain is told about as a second click);
// - inputs after which the screen came back to where it was before them, while later inputs still followed
//   (`undone`: a menu opened and closed again, a wrong dropdown opened and dismissed).
//
// Everything else stays the act, in order. When an input can't be matched to its sub-step, nothing is split: the act
// stays whole, as before, and the reason is logged.
import type { FACT_SIGNALS, SubStep } from '@roverqa/shared';
import type { ObservedInput } from './reaction.js';
import { NOT_INPUT, sameTarget } from './timed.js';

/** One input of the act: its sub-step and the screen right before it. */
export interface InputFrame {
  /** Position of the input's sub-step in the act's sub-steps. */
  at: number;
  step: SubStep;
  /** Just before the input reached the page (the hands' clock). */
  inputAt: number;
  /** Its first reaction as the watch saw it; null = none within the grace period, before the next input. */
  firstReactionAt: number | null;
  /** The screen right before it (in memory); null = no frame. */
  before: Buffer | null;
}

/** The signals this agent measures. */
export type FactSignal = (typeof FACT_SIGNALS)[number];

/** Inputs of the act (positions in `TryPlan.inputs`) that didn't get there, and why. */
export interface RetryTry {
  inputs: number[];
  reason: 'no_reaction' | 'undone';
}

export interface TryPlan {
  inputs: InputFrame[];
  /** The retries, in input order; none = the act is every input. */
  retries: RetryTry[];
  /** Positions (in `inputs`) of the inputs that are the act, in order. */
  act: number[];
  /** Measured signals for the act's fact. */
  signals: FactSignal[];
  /**
   * The first of two pointer inputs on the same target that changed nothing before the second (position in
   * `inputs`), when the second followed only after the grace period: the app ignored a click, as a second click.
   */
  ignored: number | null;
}

/** Pointer inputs that press an element (a hover or a drag is no click). */
const PRESS = new Set(['Tap', 'DoubleClick', 'RightClick']);

/** The instruction asks for the repetition itself ("click + twice"): repeated inputs are the intent, not fumbling. */
export function asksToRepeat(instruction: string): boolean {
  return /\b(?:twice|again|repeatedly|two times|three times|\d+\s*(?:x|times))\b/i.test(instruction);
}

/**
 * Each watched input with its sub-step: the act's action sub-steps from `from` on (no Sleep / Finished / Assert),
 * matched in order. Null when they don't line up (a different count, or a name the port reported that the sub-step
 * doesn't carry): the act can't be split safely.
 */
export function matchInputs(each: readonly ObservedInput[], substeps: readonly SubStep[], from: number): InputFrame[] | null {
  const steps = substeps.flatMap((s, at) => (at >= from && s.kind === 'action' && !NOT_INPUT.has(s.action_type ?? '') ? [{ s, at }] : []));
  if (steps.length !== each.length) return null;
  const out: InputFrame[] = [];
  for (const [i, e] of each.entries()) {
    const step = steps[i];
    if (!step) return null;
    const { s, at } = step;
    if (e.name !== null && e.name !== s.action_type) return null;
    out.push({ at, step: s, inputAt: e.inputAt, firstReactionAt: e.firstReactionAt, before: e.before });
  }
  return out;
}

/**
 * Split the act's inputs into the act and its retries. `after`: the act's after frame (the screen after its last
 * input). `changed`: did the screen change between two frames (the act's own pixel rule).
 */
export function planTries(
  inputs: InputFrame[],
  after: Buffer,
  o: { instruction: string; graceMs: number; changed: (a: Buffer, b: Buffer) => boolean },
): TryPlan {
  const n = inputs.length;
  const frame = (k: number) => (k < n ? (inputs[k]?.before ?? null) : after);
  const memo = new Map<string, boolean | null>();
  /** Same screen before input `i` and before input `k` (k = n: after the act)? null = can't tell. */
  const same = (i: number, k: number): boolean | null => {
    const key = `${i}:${k}`;
    let v = memo.get(key);
    if (v === undefined) {
      const a = frame(i);
      const b = frame(k);
      v = a && b ? !o.changed(a, b) : null;
      memo.set(key, v);
    }
    return v;
  };
  const retried = new Set<number>();
  const retries: RetryTry[] = [];
  const signals = new Set<FactSignal>();
  let ignored: number | null = null;
  const repeatAsked = asksToRepeat(o.instruction);

  // Undone: the screen before input i is back before input j+1, something changed in between, and inputs follow.
  for (let i = 0; i < n - 1; ) {
    let end = -1;
    for (let j = n - 2; j > i && end < 0; j--) {
      if (same(i, j + 1) !== true) continue;
      for (let k = i + 1; k <= j; k++) if (same(i, k) === false) end = j;
    }
    if (end < 0) {
      i++;
      continue;
    }
    const span = Array.from({ length: end - i + 1 }, (_, x) => i + x);
    for (const k of span) retried.add(k);
    retries.push({ inputs: span, reason: 'undone' });
    i = end + 1;
  }

  // The same target pressed twice in a row: a signal; the first is a retry when it changed nothing before the second.
  for (let i = 0; i < n - 1; i++) {
    const a = inputs[i];
    const b = inputs[i + 1];
    if (!a || !b || !PRESS.has(a.step.action_type ?? '') || !PRESS.has(b.step.action_type ?? '') || !sameTarget(a.step, b.step)) continue;
    if (repeatAsked) continue;
    signals.add('repeated_input');
    if (retried.has(i) || same(i, i + 1) !== true) continue;
    signals.add('first_input_no_reaction');
    retried.add(i);
    retries.push({ inputs: [i], reason: 'no_reaction' });
    if (ignored === null && b.inputAt - a.inputAt >= o.graceMs) ignored = i;
  }
  retries.sort((x, y) => (x.inputs[0] ?? 0) - (y.inputs[0] ?? 0));
  const act = inputs.map((_, k) => k).filter((k) => !retried.has(k));
  // The act keeps at least its last input: a plan that retries everything is no plan.
  if (act.length === 0) return { inputs, retries: [], act: inputs.map((_, k) => k), signals: [...signals], ignored: null };
  return { inputs, retries, act, signals: [...signals], ignored };
}
