// The act pipeline: perform one act, time the app's response, retry an act that changed nothing, and check the
// outcome (spec §22). The session host decides whether an act may run and what the brain is told afterwards; this
// owns what happens between the screenshot before and the verification after, and the timing that comes with it.
import {
  type ActVerification,
  type AssignmentId,
  DEFAULT_TIMEOUTS,
  type ElementId,
  GRACE_CHECK_MS,
  type InputId,
  type Known,
  type McpToolOutput,
  type ResponseTiming,
  type SubStep,
  type Timeouts,
  unknown,
} from '@roverqa/shared';
import { type ChangeClass, classifyChange, type PixelDiff, pixelDiff } from '../explore/diff.js';
import { type Expectation, noReactionNote, responseNote, secondClickNote, verifyAct } from '../explore/verify.js';
import { type Reaction, type TryRun, tryInputs } from '../hands/act-inputs.js';
import type { MappedSubSteps } from '../hands/dump.js';
import {
  type ActOutcome,
  type BrowserAction,
  baselineMsFromEnv,
  type FactSink,
  type Observed,
  type ObservedInput,
  type PlannedAction,
  SETTLE_QUIET_MS,
  type Settled,
  SharedHands,
  secondClickTarget,
} from '../hands/index.js';
import { type InputCause, type InputDraft, type InputRecorder, noneWithin, reactedAfter } from '../hands/inputs.js';
import { matchInputs, planTries, type RetryTry, type TryPlan } from '../hands/tries.js';
import { imageRefFor, padRect, perceptualHash } from '../image/png.js';
import type { CredentialHands } from '../masking/index.js';
import { checkSymptom } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import type { Shot, StepDraft, StepRecorder } from './steps.js';

type Location = McpToolOutput<'look'>['location'];

/** The timeouts an act runs under. `grace_ms` missing = no grace period. */
export type ActTimeouts = Pick<Timeouts, 'act_ms' | 'settle_ms'> & Partial<Pick<Timeouts, 'grace_ms' | 'slow_response_ms'>>;

/** A stored screenshot and how long taking it took. */
export interface CapturedShot extends Shot {
  ms: number;
}

/**
 * The element of an assignment on the inputs of one try of the act made for it. Only an input on a place of the screen
 * can be on an element. The try's one such input was on it; of several, the agent cannot tell which one was, and says so.
 */
function onElement(drafts: InputDraft[], id: Known<ElementId> | undefined): InputDraft[] {
  const placed = drafts.filter((d) => d.point != null).length;
  if (id === undefined || placed === 0) return drafts;
  const elementId = placed === 1 ? id : unknown('ambiguous', `the act made ${placed} inputs on places of the screen for one element`);
  return drafts.map((d) => (d.point != null ? { ...d, elementId } : d));
}

/** What the pipeline needs from the session host: the browser, the vision endpoint, and its step bookkeeping. */
export interface ActPipelineDeps {
  hands: CredentialHands;
  vision: VisionCaller;
  timeouts: ActTimeouts;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** A masked screenshot, stored as a blob. */
  capture(): Promise<CapturedShot>;
  /** A masked screenshot kept in memory only. */
  peek(): Promise<Shot>;
  store(shot: Shot): void;
  /** Where the act records its vision usage and counters: on the step in progress. */
  steps: Pick<StepRecorder, 'usage' | 'count'>;
  /** The settle wait's quiet window (default SETTLE_QUIET_MS). */
  quietMs?: number;
  /** Where the action facts go (C2 `action.fact`); without it none are built. */
  facts?: FactSink;
  /** The baseline frame's wait in ms, 0 = off (default: ROVERQA_BASELINE_MS, else 300). Only with `facts`. */
  baselineMs?: number;
  /** Where an act that couldn't be split into its tries says why (the act stays whole). */
  log?: (msg: string) => void;
  /**
   * Where the act's device actions go as input records (hands/inputs.ts), one per action, and the act that spans
   * them. Without it none are written.
   */
  records?: InputRecorder;
  /** Identify navigating plan screenshots and attach them to their sub-steps. */
  planShots(draft: StepDraft, mapped: MappedSubSteps, refHash: string, offset: number): Promise<{ passed: Location[]; refHash: string }>;
}

/** What to perform: an instruction, planned by Midscene unless a browser action or a recorded flow replaces it. */
export interface ActRequest {
  instruction: string;
  browser: BrowserAction | null;
  replay: Record<string, unknown>[] | null;
  /** Why the brain acts, in its words: travels on the act record as said. */
  thought?: string | null;
  /** The assignment this act carries out, when the brain said so: copied onto the act record. */
  assignmentId?: AssignmentId | null;
  /** The element of that assignment, as control named it: copied onto the inputs the act makes for it. */
  elementId?: Known<ElementId>;
  /** Why the act's device actions run (default: the brain decided). A retry of the hands names the input it repeats. */
  cause?: InputCause;
}

/** One performed act: what ran, what it changed, and how fast the app answered. */
export interface ActRun {
  /** The final try (after a retry, its sub-steps include the first try's). */
  outcome: ActOutcome;
  substeps: SubStep[];
  actMs: number;
  passedThrough: Location[];
  after: CapturedShot;
  diff: PixelDiff;
  change: ChangeClass;
  retried: boolean;
  /** Where the final try's sub-steps start in `substeps` (0, or after the first try when retried). */
  finalFrom: number;
  /** Set for acts whose effect must show (see `timed`). */
  response: ResponseTiming | null;
  slowMs: number;
  /** Last frame of the grace period that still showed no change (in memory; evidence for timing findings). */
  quiet: Shot | null;
  /**
   * Second click or no reaction (the retry hit the same element): the screen at the end of the grace period after the
   * first try, which is what such a symptom shows, and how many sub-steps the first try had (for the repro).
   */
  firstTry: (Shot & { substeps: number }) | null;
  /**
   * How the screen came to rest after the (final) act: first reaction, settled time, or not settled at the end of the
   * grace period. Measured after the grace logic above, which it doesn't change.
   */
  settle: Settled;
  /** The final try's input moment (the hands' clock). */
  inputAt: number;
  /** A deep-locate pass ran during the act (the retry, or a small target). */
  refined: boolean;
  /**
   * The final try's inputs split into the act and the inputs that got nowhere (hands/tries.ts); null when the act is
   * every input (one input, nothing to split, or inputs that couldn't be matched to their sub-steps).
   */
  tries: TryPlan | null;
  /** After a deep-locate retry: the first try as its own try (a retry fact), with its input moment and end. */
  firstAttempt: { inputAt: number; endAt: number; after: Shot; reason: 'no_reaction' | 'missed_target'; same: boolean } | null;
  /** The input records written for the act's device actions, in order (none without `records`). */
  inputIds: InputId[];
}

/** An intermediate route stop's yes/no answer ("is this the X screen?"). */
export interface CheapCheck {
  ok: boolean;
  note: string;
  target: { screenId: string; name: string };
}

/** What the outcome check looks at. */
export interface CheckInput {
  instruction: string;
  outcome: ActVerification['outcome'];
  expect: Expectation | null;
  afterScreenId: string | null;
  cheap: CheapCheck | null;
}

/** Run state while an act is performed and retried. */
interface Running extends Omit<ActRun, 'settle' | 'inputAt' | 'refined' | 'tries' | 'inputIds'> {
  /** What the reaction watch saw of the final try's inputs, and of the first try's after a retry. */
  observed: Observed | null;
  firstObserved: Observed | null;
  /** Inputs of a recorded flow that broke before the first try's planner took over. */
  prior: readonly ObservedInput[];
  /** When the final try's helper returned, and how long the agent then worked before it looked at the screen. */
  returnedAt: number;
  unwatchedMs: number;
  /** The grace poll saw the final try's reaction. */
  polled: boolean;
  refHash: string;
  /** The final try's input moment, when its after frame was taken, and where its grace period starts. */
  zero: number;
  afterAt: number;
  windowStart: number;
  /** Watched from the input: when the screen first reacted and last changed (before `afterAt`). */
  reactedAt?: number;
  changedAt?: number;
  /** Not watched: the first look that showed the reaction (the first reaction is an upper bound). */
  firstLookAt?: number;
}

export class ActPipeline {
  /** The hands discovery and the replayer share (hands/): act, first look, grace poll and timing. */
  private readonly h: SharedHands;

  constructor(private readonly d: ActPipelineDeps) {
    this.h = new SharedHands({
      port: d.hands,
      graceMs: d.timeouts.grace_ms ?? 0,
      now: () => d.now(),
      sleep: (ms) => d.sleep(ms),
      capture: () => d.capture(),
      peek: () => d.peek(),
      store: (shot) => d.store(shot),
      ...(d.quietMs !== undefined ? { quietMs: d.quietMs } : {}),
      ...(d.facts ? { facts: d.facts, baselineMs: d.baselineMs ?? baselineMsFromEnv() } : {}),
    });
  }

  /** The act's before frame, stored; on a newly reached screen taken twice, the first kept as the fact's baseline. */
  before(): Promise<CapturedShot> {
    return this.h.before(() => this.d.capture(), true);
  }

  private get graceMs(): number {
    return this.d.timeouts.grace_ms ?? 0;
  }

  /** Perform the act, wait out the grace period, and retry once with deep-locate when nothing visible changed. */
  async run(draft: StepDraft, req: ActRequest, before: CapturedShot): Promise<ActRun> {
    // A replay that breaks (an entry Midscene can't run any more) falls back to planning the edge's action once.
    const action: PlannedAction = req.browser
      ? { kind: 'browser', action: req.browser }
      : req.replay?.length
        ? { kind: 'flow', entries: req.replay, fallback: req.instruction }
        : { kind: 'instruction', text: req.instruction };
    const deepBefore = this.h.stats().deepLocates;
    const acted = await this.h.act(action, { timeoutMs: this.d.timeouts.act_ms });
    const outcome = acted.outcome;
    // Response times count from the input, not from the end of the act: Midscene waits for navigation and network
    // idle after an action before it returns, and planShots below may call the vision model.
    const actReturned = acted.returnedAt;
    const zero = acted.inputAt;
    if (outcome.mapped.tokens.calls) this.d.steps.usage(draft, 'plan', outcome.mapped.tokens, outcome.ms, outcome.mapped.tokens.calls);
    const planned = await this.d.planShots(draft, outcome.mapped, perceptualHash(before.png), 0);
    const actEnd = this.d.now();
    const after = await this.h.look(this.d.timeouts.settle_ms, zero);
    const firstLook = this.d.now();
    const diff = pixelDiff(before.png, after.png);
    const r: Running = {
      outcome,
      substeps: [...outcome.mapped.substeps],
      actMs: outcome.ms,
      passedThrough: planned.passed,
      refHash: planned.refHash,
      after,
      diff,
      change: classifyChange(diff),
      retried: false,
      finalFrom: 0,
      response: null,
      slowMs: this.d.timeouts.slow_response_ms ?? DEFAULT_TIMEOUTS.slow_response_ms,
      quiet: null,
      firstTry: null,
      firstAttempt: null,
      observed: acted.observed ?? null,
      firstObserved: null,
      prior: acted.prior ?? [],
      returnedAt: actReturned,
      unwatchedMs: Math.max(0, actEnd - actReturned),
      polled: false,
      zero,
      afterAt: firstLook,
      windowStart: actEnd,
    };
    // Acts whose effect must show (hands.isTimed): only these are timed and retried. Any other act's reaction is only
    // seen on the first look (an upper bound, never a slow response).
    if (!this.h.isTimed(req.instruction, req.browser)) {
      if (r.change !== 'none') r.firstLookAt = firstLook;
      return this.settled(r, deepBefore, req, before);
    }
    if (r.change !== 'none') {
      const watched = this.watched(acted.observed);
      if (watched) {
        // Watched from the input: the first frame that changed, while the act's helper was still busy.
        r.reactedAt = watched.reactedAt;
        r.changedAt = watched.changedAt;
        const ms = Math.max(0, Math.round(watched.reactedAt - zero));
        const late = ms > this.d.timeouts.settle_ms;
        r.response = this.timing(r, late ? 'within_grace' : 'immediate', ms, late);
      } else {
        // Seen only on the first look: from the input to that look, without the plan screenshots between the act's
        // return and its end (Rover's own vision calls, not the app's time). An upper bound.
        r.firstLookAt = firstLook;
        r.response = this.timing(r, 'immediate', Math.max(0, Math.round(actReturned - zero + (firstLook - actEnd))), false);
      }
    } else if (this.graceMs > 0) {
      await this.graceCheck(r, before, zero, actEnd);
    }
    // Act-outcome check, part 1 (spec §22): nothing visible changed within the grace period, whatever Midscene said.
    // Retry once with deep-locate (crop + re-locate every target): R1's false positives were clicks that missed
    // small row links.
    // Not after a refused model call: the retry would be refused too, and the act never reached the page.
    if (r.change === 'none' && !r.outcome.infra) await this.retry(draft, r, req.instruction, before);
    return this.settled(r, deepBefore, req, before);
  }

  /** The act's action fact (C2), from the hands: sent once the step is (the session host calls this after `step`). */
  fact(
    stepId: string,
    r: ActRun,
    req: Pick<ActRequest, 'instruction' | 'browser'>,
    before: Shot,
    outcome: 'exit' | 'local' | 'inert',
    /** The observations of the screens before and after, when the map identified them. */
    observations: [string | undefined, string | undefined],
  ): void {
    const common = {
      stepId,
      instruction: req.instruction,
      browser: req.browser,
      substeps: r.substeps,
      refined: r.refined,
      measure: { settle_ms: this.d.timeouts.settle_ms, grace_ms: this.graceMs, check_ms: GRACE_CHECK_MS },
    };
    // The step's retries first, in the order they happened, then its act (engine-contract.md#action-fact).
    const first = r.firstAttempt;
    if (first) {
      this.h.fact({
        ...common,
        only: r.substeps.map((_, i) => i).filter((i) => i < r.finalFrom),
        status: 'ok',
        zero: first.inputAt,
        before: before.ref,
        settle: this.noReaction(first.inputAt, first.endAt, first.after),
        outcome: 'inert',
        role: 'retry',
        retryReason: first.reason,
        beforeObservationId: observations[0] ?? null,
      });
    }
    const t = r.tries;
    const skip = new Set(t?.retries.flatMap((x) => x.inputs.flatMap((k) => t.inputs[k]?.at ?? [])) ?? []);
    if (t) for (const x of t.retries) this.retryFact(common, r, t, x, x.inputs[0] === 0 && !first ? before : null, observations[0]);
    // The act begins at its first input: after retries that came first, on the screen right before that input.
    const k0 = t?.act[0] ?? 0;
    const actBefore = t && k0 > 0 ? this.inputShot(r, t, k0) : null;
    const signals = [...(t?.signals ?? []), ...(first?.same ? (['repeated_input', 'first_input_no_reaction'] as const) : [])];
    this.h.fact({
      ...common,
      sequenceFrom: r.finalFrom,
      ...(skip.size ? { only: r.substeps.map((_, i) => i).filter((i) => !skip.has(i)) } : {}),
      status: r.outcome.status === 'failed' ? 'failed' : 'ok',
      zero: r.inputAt,
      before: (actBefore ?? before).ref,
      settle: r.settle,
      outcome,
      role: 'act',
      signals: [...new Set(signals)],
      beforeObservationId: actBefore ? null : (observations[0] ?? null),
      afterObservationId: observations[1] ?? null,
    });
  }

  /** One try of the act that got nowhere, as its own fact: from its first input to the screen before the next. */
  private retryFact(
    common: Omit<Parameters<SharedHands['fact']>[0], 'status' | 'zero' | 'before' | 'settle' | 'outcome'>,
    r: ActRun,
    t: TryPlan,
    x: RetryTry,
    before: Shot | null,
    beforeObservationId: string | undefined,
  ): void {
    const i = x.inputs[0];
    const last = x.inputs.at(-1);
    const first = i === undefined ? undefined : t.inputs[i];
    if (i === undefined || last === undefined || !first) return;
    const end = last + 1;
    const shot = before ?? this.inputShot(r, t, i);
    const after = this.inputShot(r, t, end);
    if (!shot || !after) return;
    const done = x.inputs.every((k) => t.inputs[k]?.step.status === 'finished');
    const endAt = t.inputs[end]?.inputAt ?? r.inputAt;
    const settle: Settled =
      x.reason === 'no_reaction'
        ? this.noReaction(first.inputAt, endAt, after)
        : this.cameBack(first.inputAt, first.firstReactionAt, endAt, after);
    this.h.fact({
      ...common,
      only: x.inputs.flatMap((k) => t.inputs[k]?.at ?? []),
      status: done ? 'ok' : 'failed',
      zero: first.inputAt,
      before: shot.ref,
      settle,
      outcome: 'inert',
      role: 'retry',
      retryReason: x.reason,
      beforeObservationId: before ? (beforeObservationId ?? null) : null,
    });
  }

  /** Nothing changed from the input at `zero` to the frame at `endAt`. */
  private noReaction(zero: number, endAt: number, frame: Shot): Settled {
    return {
      result: 'no_reaction',
      firstReactionMs: null,
      settledMs: Math.max(0, Math.round(endAt - zero)),
      frame,
      quietMs: this.d.quietMs ?? SETTLE_QUIET_MS,
    };
  }

  /** The screen changed after the input at `zero` and was back where it began by the frame at `endAt`. */
  private cameBack(zero: number, reactedAt: number | null, endAt: number, frame: Shot): Settled {
    const end = Math.max(0, Math.round(endAt - zero));
    // Not watched within the grace period: the frame before the next input is the first look that showed it.
    const first = reactedAt === null ? end : Math.min(end, Math.max(0, Math.round(reactedAt - zero)));
    return {
      result: 'settled',
      firstReactionMs: first,
      settledMs: end,
      frame,
      quietMs: this.d.quietMs ?? SETTLE_QUIET_MS,
      ...(reactedAt === null ? { firstLookMs: end } : {}),
    };
  }

  /**
   * The screen right before input `k` of the split act (k = every input: the act's after frame), masked for the
   * credentials the act typed before it, and stored. Null when the watch has no frame for it.
   */
  private inputShot(r: ActRun, t: TryPlan, k: number): Shot | null {
    if (k >= t.inputs.length) return { png: r.after.png, ref: r.after.ref };
    const input = t.inputs[k];
    const png = input?.before;
    if (!input || !png) return null;
    const m = this.d.hands.maskActFrame(r.substeps, input.step.index, png);
    const shot = { png: m.png, ref: imageRefFor(m.png, { masked: m.masked }) };
    this.d.store(shot);
    return shot;
  }

  /**
   * The reaction the watch saw for the act's last input, when it saw one before the act returned. An act that reacted
   * only to an earlier input (or after the watch gave up) has none: its first look is the measurement.
   */
  private watched(o: Observed | null | undefined): { reactedAt: number; changedAt: number } | null {
    if (!o || o.firstReactionAt === null) return null;
    return { reactedAt: o.firstReactionAt, changedAt: o.lastChangeAt ?? o.firstReactionAt };
  }

  /**
   * The final try's inputs split into the act and the tries that got nowhere (hands/tries.ts). A press the app ignored
   * until the same target was pressed again, after the grace period, is reported as a second click.
   */
  private tries(r: Running, req: ActRequest): TryPlan | null {
    const each = r.observed?.each ?? [];
    if (req.browser || each.length < 2) return null;
    const inputs = matchInputs(each, r.substeps, r.finalFrom);
    if (!inputs) {
      this.d.log?.(`act kept whole: its ${each.length} inputs don't line up with its sub-steps (${JSON.stringify(req.instruction)})`);
      this.d.steps.count('tries_unmatched');
      return null;
    }
    const plan = planTries(inputs, r.after.png, {
      instruction: req.instruction,
      graceMs: this.graceMs,
      changed: (a, b) => classifyChange(pixelDiff(a, b)) !== 'none',
    });
    if (!plan.retries.length && !plan.signals.length) return null;
    this.d.steps.count('tries_split', plan.retries.length ? 1 : 0);
    const k = plan.ignored;
    if (k !== null && !r.retried && r.change !== 'none' && this.graceMs > 0) {
      // The app ignored the first press for the whole wait; the second press on the same target worked.
      const next = plan.inputs[k + 1];
      const png = next?.before;
      if (next && png) {
        const m = this.d.hands.maskActFrame(r.substeps, next.step.index, png);
        r.firstTry = { png: m.png, ref: imageRefFor(m.png, { masked: m.masked }), substeps: next.at };
        r.response = this.timing(r, 'second_click', null, true);
      }
    }
    return plan;
  }

  /** The settle wait from the act's after frame (hands.settle): the grace logic's result stays as it is. */
  private async settled(r: Running, deepBefore: number, req: ActRequest, before: Shot): Promise<ActRun> {
    const reacted = r.change !== 'none';
    const settle = await this.h.settle({
      zero: r.zero,
      after: { png: r.after.png, ref: r.after.ref },
      afterAt: r.afterAt,
      reacted,
      ...(reacted && r.reactedAt !== undefined ? { reactedAt: r.reactedAt, changedAt: r.changedAt ?? r.reactedAt } : {}),
      ...(reacted && r.firstLookAt !== undefined ? { firstLookAt: r.firstLookAt } : {}),
      deadline: r.windowStart + this.graceMs,
      ...(this.d.quietMs !== undefined ? { quietMs: this.d.quietMs } : {}),
    });
    const tries = this.tries(r, req);
    const inputIds = this.recorded(r, settle, req, before);
    const { refHash: _h, zero: _z, afterAt: _a, windowStart: _w, reactedAt: _r, changedAt: _c, firstLookAt: _l, observed: _o, ...rest } = r;
    const { firstObserved: _f, prior: _i, returnedAt: _t, unwatchedMs: _u, polled: _p, ...run } = rest;
    return { ...run, settle, inputAt: r.zero, refined: this.h.stats().deepLocates > deepBefore, tries, inputIds };
  }

  /**
   * The act's device actions as input records, one per action, then the act record that spans them. After a
   * deep-locate retry the first try's inputs come first, and the retry's inputs name the input they repeat.
   */
  private recorded(r: Running, settle: Settled, req: ActRequest, before: Shot): InputId[] {
    const records = this.d.records;
    if (!records) return [];
    // The records are written beside the act: a record that cannot be written never fails the act itself.
    try {
      return this.inputs(records, r, settle, req, before);
    } catch (e) {
      this.d.log?.(`the act's input records could not be written: ${String(e)}`);
      return [];
    }
  }

  private inputs(records: InputRecorder, r: Running, settle: Settled, req: ActRequest, before: Shot): InputId[] {
    // A window resize is not an input of the app, yet the next input starts on another screen. What ran is what the
    // device said (the sub-step), not what the instruction asked for.
    if (r.substeps.some((s) => s.kind === 'action' && s.action_type === 'Resize')) {
      if (r.substeps.some((s) => s.action_type === 'Resize' && s.status === 'finished'))
        records.gap('not_tracked', 'the window was resized');
      return [];
    }
    const act = records.act({ instruction: req.instruction, thought: req.thought ?? null }, req.assignmentId ?? null);
    const rules = {
      graceMs: this.graceMs,
      quietMs: settle.quietMs,
      changed: (a: Buffer, b: Buffer) => classifyChange(pixelDiff(a, b)) !== 'none',
      frame: (index: number, png: Buffer): Shot => {
        const m = this.d.hands.maskActFrame(r.substeps, index, png);
        return { png: m.png, ref: imageRefFor(m.png, { masked: m.masked }) };
      },
    };
    const own = req.cause ?? { type: 'brain' as const };
    const first = r.firstAttempt;
    let cause: InputCause = own;
    if (first) {
      const ms = first.endAt - first.inputAt;
      const t: TryRun = {
        substeps: r.substeps,
        from: 0,
        to: r.finalFrom,
        observed: r.firstObserved,
        lead: r.prior,
        before,
        after: first.after,
        inputAt: first.inputAt,
        last: this.cameAndWent(r.firstObserved, ms) ?? { first: noneWithin(ms), settled: noneWithin(ms) },
        watchedMs: ms,
        cause: () => own,
      };
      let repeated: InputId | null = null;
      for (const d of onElement(tryInputs(t, rules), req.elementId)) repeated = act.input(d) ?? repeated;
      if (repeated) cause = { type: 'retry_of', input: repeated, reason: first.reason };
    }
    const t: TryRun = {
      substeps: r.substeps,
      from: r.finalFrom,
      to: r.substeps.length,
      observed: r.observed,
      ...(first ? {} : { lead: r.prior }),
      before: first ? first.after : before,
      after: settle.frame,
      inputAt: r.zero,
      last: this.reaction(r, settle),
      watchedMs: Math.max(settle.settledMs, r.afterAt - r.zero),
      cause: () => cause,
    };
    for (const d of onElement(tryInputs(t, rules), req.elementId)) act.input(d);
    act.close();
    return act.inputIds;
  }

  /**
   * How the screen reacted to the final try's last input. A time is measured only when the screen was watched from
   * the input with no work of the agent in between: by the reaction watch, or by the grace poll right after it.
   * A reaction first seen on a look after the agent's own work (its vision calls) is at most that long.
   */
  private reaction(r: Running, s: Settled): Reaction {
    if (s.result === 'no_reaction' || s.firstReactionMs === null) {
      const none = noneWithin(s.settledMs);
      return this.cameAndWent(r.observed, s.settledMs) ?? { first: none, settled: none };
    }
    const close = r.unwatchedMs <= GRACE_CHECK_MS;
    const watched = r.observed !== null && (r.reactedAt !== undefined || (r.polled && close));
    // What the watch saw of this input counts whatever the act was said to be: the words decide nothing here.
    const seen = r.observed?.firstReactionAt ?? null;
    const first = seen !== null ? reactedAfter(Math.min(seen - r.zero, s.settledMs), false) : reactedAfter(s.firstReactionMs, !watched);
    if (s.result === 'not_settled') return { first, settled: noneWithin(s.settledMs) };
    // Only with no work of the agent between the watch and the settle wait: the screen can change again while the
    // agent reads its plan screenshots, and nobody looks then.
    if (watched && close) return { first, settled: reactedAfter(s.settledMs, false) };
    // Otherwise the bound is the look that showed the screen at rest, not the last change the watch saw.
    return { first, settled: reactedAfter(Math.max(s.settledMs, r.afterAt - r.zero), true) };
  }

  /**
   * A reaction the watch saw of a try's last input although the try ended on the screen it began on (a notice that
   * shows and goes): the first reaction is what the watch measured, and the screen was back at most `ms` later.
   * Null when the watch saw none.
   */
  private cameAndWent(o: Observed | null, ms: number): Reaction | null {
    const seen = o?.firstReactionAt ?? null;
    if (!o || seen === null) return null;
    const first = Math.max(0, seen - o.inputAt);
    return { first: reactedAfter(first, false), settled: reactedAfter(Math.max(first, ms), true) };
  }

  private timing(
    r: Pick<ActRun, 'slowMs'>,
    reaction: ResponseTiming['reaction'],
    responseMs: number | null,
    graceUsed: boolean,
  ): ResponseTiming {
    return this.h.timing({
      reaction,
      response_ms: responseMs,
      grace_used: graceUsed,
      grace_ms: this.graceMs,
      check_ms: GRACE_CHECK_MS,
      slow_response_ms: r.slowMs,
    });
  }

  /**
   * The grace period: a dialog or page that takes longer than settle_ms to render is not an ignored click. Check the
   * screen every GRACE_CHECK_MS (local pixel diffs against `before`, no vision calls) until it changes or `grace_ms`
   * after the act have passed; the first changed frame becomes the act's after-screenshot.
   */
  private async graceCheck(r: Running, before: Shot, zero: number, actEnd: number): Promise<void> {
    this.d.steps.count('grace_used');
    const g = await this.h.watch({
      before: before.png,
      zero,
      windowStart: actEnd,
      graceMs: this.graceMs,
      checkMs: GRACE_CHECK_MS,
      lookFirst: false,
    });
    r.quiet = g.quiet ?? { png: r.after.png, ref: r.after.ref };
    if (!g.changed) return;
    this.h.store(g.changed);
    r.after = { ...g.changed, ms: r.after.ms };
    r.diff = pixelDiff(before.png, r.after.png);
    r.change = classifyChange(r.diff);
    r.afterAt = zero + (g.responseMs ?? 0);
    r.response = this.timing(r, 'within_grace', g.responseMs, true);
    r.polled = true;
    this.d.steps.count('grace_changed');
  }

  /** The deep-locate retry. Its sub-steps follow the first try's; the response says whether it hit the same element. */
  private async retry(draft: StepDraft, r: Running, instruction: string, before: Shot): Promise<void> {
    r.retried = true;
    const firstAfter = r.quiet ?? { png: r.after.png, ref: r.after.ref };
    const firstInputAt = r.zero;
    const firstEnd = this.d.now();
    const acted = await this.h.act({ kind: 'instruction', text: instruction, deepLocate: true }, { timeoutMs: this.d.timeouts.act_ms });
    const second = acted.outcome;
    const offset = r.substeps.length;
    r.finalFrom = offset;
    for (const sub of second.mapped.substeps) r.substeps.push({ ...sub, index: sub.index + offset });
    r.actMs += second.ms;
    if (second.mapped.tokens.calls) this.d.steps.usage(draft, 'plan', second.mapped.tokens, second.ms, second.mapped.tokens.calls);
    const shifted = { ...second.mapped, substeps: r.substeps.slice(offset) };
    const more = await this.d.planShots(draft, shifted, r.refHash, offset);
    r.passedThrough = [...r.passedThrough, ...more.passed];
    r.refHash = more.refHash;
    r.outcome = { ...second, mapped: { ...second.mapped, substeps: r.substeps } };
    r.firstObserved = r.observed;
    r.observed = acted.observed ?? null;
    r.returnedAt = acted.returnedAt;
    r.unwatchedMs = Math.max(0, this.d.now() - acted.returnedAt);
    r.polled = false;
    r.after = await this.h.look(this.d.timeouts.settle_ms, acted.inputAt);
    r.zero = acted.inputAt;
    r.afterAt = this.d.now();
    r.windowStart = r.afterAt;
    r.diff = pixelDiff(before.png, r.after.png);
    r.change = classifyChange(r.diff);
    // The retry's reaction: watched from its input, or seen on this look (an upper bound).
    const watched = r.change !== 'none' ? this.watched(acted.observed) : null;
    delete r.reactedAt;
    delete r.changedAt;
    delete r.firstLookAt;
    if (watched) {
      r.reactedAt = watched.reactedAt;
      r.changedAt = watched.changedAt;
    } else if (r.change !== 'none') r.firstLookAt = r.afterAt;
    // Same element both times: the app ignored the first click for the whole grace period (second_click), or
    // didn't react at all (none). A retry elsewhere corrected a missed first click: not an app bug.
    const same = secondClickTarget(r.substeps.slice(0, offset), r.substeps.slice(offset));
    r.response = this.timing(r, !same ? 'retry_elsewhere' : r.change !== 'none' ? 'second_click' : 'none', null, this.graceMs > 0);
    if (same) r.firstTry = { png: firstAfter.png, ref: firstAfter.ref, substeps: offset };
    // The first try is a try of its own: a retry fact that a replay skips.
    if (offset > 0)
      r.firstAttempt = { inputAt: firstInputAt, endAt: firstEnd, after: firstAfter, reason: same ? 'no_reaction' : 'missed_target', same };
  }

  /** Intermediate route stop: one yes/no question instead of a full describe (vision cost rule 1). */
  async cheapCheck(draft: StepDraft, after: Shot, target: { screenId: string; name: string }): Promise<CheapCheck> {
    const a = await checkSymptom(this.d.vision, after.png, `Is this the "${target.name}" screen of the app?`);
    this.d.steps.usage(draft, 'symptom_check', a.usage, a.ms);
    return { ok: a.answer === 'yes', note: a.explanation, target };
  }

  /** Act-outcome check, part 2 (spec §22): did the act do what it was meant to? With the response timing's note. */
  async check(draft: StepDraft, r: ActRun, c: CheckInput): Promise<ActVerification> {
    const v = c.cheap
      ? {
          verification: {
            outcome: c.outcome,
            verified: c.cheap.ok,
            method: 'vision' as const,
            retried: r.retried,
            note: c.cheap.ok ? `reached ${c.cheap.target.name}` : `expected ${c.cheap.target.name}: ${c.cheap.note}`,
          },
          vision: null,
        }
      : await verifyAct(this.d.vision, {
          instruction: c.instruction,
          outcome: c.outcome,
          retried: r.retried,
          expect: c.expect,
          afterScreenId: c.afterScreenId,
          afterPng: r.after.png,
          changedBox: r.diff.box ? padRect(r.diff.box, 24, this.d.hands.viewport) : null,
        });
    if (v.vision) this.d.steps.usage(draft, 'symptom_check', v.vision.usage, v.vision.ms);
    const response = r.response;
    const verification: ActVerification = response ? { ...v.verification, response } : v.verification;
    if (r.firstTry && response?.reaction === 'second_click') {
      const n = secondClickNote(this.graceMs);
      return {
        ...verification,
        note: v.verification.note ? `${n} ${v.verification.note}` : n,
        first_try_substeps: r.firstTry.substeps,
      };
    }
    if (r.firstTry && response?.reaction === 'none') {
      return { ...verification, note: noReactionNote(this.graceMs), first_try_substeps: r.firstTry.substeps };
    }
    if (response?.reaction === 'within_grace') {
      const n = responseNote(response);
      return { ...verification, note: v.verification.note ? `${n} ${v.verification.note}` : n };
    }
    return verification;
  }
}
