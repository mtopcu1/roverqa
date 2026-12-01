// The act pipeline: perform one act, time the app's response, retry an act that changed nothing, and check the
// outcome (spec §22). The session host decides whether an act may run and what the brain is told afterwards; this
// owns what happens between the screenshot before and the verification after, and the timing that comes with it.
import {
  type ActVerification,
  DEFAULT_TIMEOUTS,
  GRACE_CHECK_MS,
  type McpToolOutput,
  type ResponseTiming,
  type SubStep,
  type Timeouts,
} from '@roverqa/shared';
import { type ChangeClass, classifyChange, type PixelDiff, pixelDiff } from '../explore/diff.js';
import { type Expectation, noReactionNote, responseNote, secondClickNote, verifyAct } from '../explore/verify.js';
import type { MappedSubSteps } from '../hands/dump.js';
import {
  type ActOutcome,
  type BrowserAction,
  baselineMsFromEnv,
  type FactSink,
  type Observed,
  type PlannedAction,
  type Settled,
  SharedHands,
  secondClickTarget,
} from '../hands/index.js';
import { padRect, perceptualHash } from '../image/png.js';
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
  /** Identify navigating plan screenshots and attach them to their sub-steps. */
  planShots(draft: StepDraft, mapped: MappedSubSteps, refHash: string, offset: number): Promise<{ passed: Location[]; refHash: string }>;
}

/** What to perform: an instruction, planned by Midscene unless a browser action or a recorded flow replaces it. */
export interface ActRequest {
  instruction: string;
  browser: BrowserAction | null;
  replay: Record<string, unknown>[] | null;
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
interface Running extends Omit<ActRun, 'settle' | 'inputAt' | 'refined'> {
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
      zero,
      afterAt: firstLook,
      windowStart: actEnd,
    };
    // Acts whose effect must show (hands.isTimed): only these are timed and retried.
    if (!this.h.isTimed(req.instruction, req.browser)) return this.settled(r, deepBefore);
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
    return this.settled(r, deepBefore);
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
    this.h.fact({
      stepId,
      instruction: req.instruction,
      browser: req.browser,
      substeps: r.substeps,
      sequenceFrom: r.finalFrom,
      status: r.outcome.status === 'failed' ? 'failed' : 'ok',
      zero: r.inputAt,
      before: before.ref,
      settle: r.settle,
      outcome,
      refined: r.refined,
      measure: { settle_ms: this.d.timeouts.settle_ms, grace_ms: this.graceMs, check_ms: GRACE_CHECK_MS },
      beforeObservationId: observations[0] ?? null,
      afterObservationId: observations[1] ?? null,
    });
  }

  /**
   * The reaction the watch saw for the act's last input, when it saw one before the act returned. An act that reacted
   * only to an earlier input (or after the watch gave up) has none: its first look is the measurement.
   */
  private watched(o: Observed | null | undefined): { reactedAt: number; changedAt: number } | null {
    if (!o || o.firstReactionAt === null) return null;
    return { reactedAt: o.firstReactionAt, changedAt: o.lastChangeAt ?? o.firstReactionAt };
  }

  /** The settle wait from the act's after frame (hands.settle): the grace logic's result stays as it is. */
  private async settled(r: Running, deepBefore: number): Promise<ActRun> {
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
    const { refHash: _h, zero: _z, afterAt: _a, windowStart: _w, reactedAt: _r, changedAt: _c, firstLookAt: _l, ...run } = r;
    return { ...run, settle, inputAt: r.zero, refined: this.h.stats().deepLocates > deepBefore };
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
    this.d.steps.count('grace_changed');
  }

  /** The deep-locate retry. Its sub-steps follow the first try's; the response says whether it hit the same element. */
  private async retry(draft: StepDraft, r: Running, instruction: string, before: Shot): Promise<void> {
    r.retried = true;
    const firstAfter = r.quiet ?? { png: r.after.png, ref: r.after.ref };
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
