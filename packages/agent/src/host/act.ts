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
  type UsageRecord,
} from '@roverqa/shared';
import type { BrowserAction } from '../explore/actions.js';
import { type ChangeClass, classifyChange, type PixelDiff, pixelDiff } from '../explore/diff.js';
import {
  type Expectation,
  mayBeInvisible,
  noReactionNote,
  responseNote,
  secondClickNote,
  secondClickTarget,
  verifyAct,
} from '../explore/verify.js';
import { padRect, perceptualHash } from '../image/png.js';
import type { CredentialHands } from '../masking/index.js';
import type { MappedSubSteps } from '../runtime/dump.js';
import type { ActOutcome } from '../runtime/hands.js';
import { inputMoment, watchForChange } from '../runtime/response-probe.js';
import { hostLoad } from '../util/load.js';
import { checkSymptom } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import type { Shot, StepDraft } from './steps.js';

type Location = McpToolOutput<'look'>['location'];
type Tokens = { input: number; output: number };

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
  usage(draft: StepDraft, purpose: UsageRecord['purpose'], tokens: Tokens, ms: number, calls?: number): void;
  count(name: string): void;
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
interface Running extends ActRun {
  refHash: string;
}

export class ActPipeline {
  constructor(private readonly d: ActPipelineDeps) {}

  private get graceMs(): number {
    return this.d.timeouts.grace_ms ?? 0;
  }

  /** Perform the act, wait out the grace period, and retry once with deep-locate when nothing visible changed. */
  async run(draft: StepDraft, req: ActRequest, before: CapturedShot): Promise<ActRun> {
    const actOpts = { timeoutMs: this.d.timeouts.act_ms };
    let actStart = this.d.now();
    let outcome = req.browser
      ? await this.browserAct(req.browser)
      : req.replay?.length
        ? await this.d.hands.replay(req.replay, actOpts)
        : await this.d.hands.act(req.instruction, actOpts);
    // A replay that broke (an entry Midscene can't run any more) falls back to planning the edge's action once.
    if (req.replay?.length && outcome.status === 'failed') {
      actStart = this.d.now();
      outcome = await this.d.hands.act(req.instruction, actOpts);
    }
    // Response times count from the input, not from the end of the act: Midscene waits for navigation and network
    // idle after an action before it returns, and planShots below may call the vision model.
    const actReturned = this.d.now();
    const zero = inputMoment(outcome, actStart, actReturned);
    if (outcome.mapped.tokens.calls) this.d.usage(draft, 'plan', outcome.mapped.tokens, outcome.ms, outcome.mapped.tokens.calls);
    const planned = await this.d.planShots(draft, outcome.mapped, perceptualHash(before.png), 0);
    const actEnd = this.d.now();
    if (this.d.timeouts.settle_ms > 0) await this.d.sleep(this.d.timeouts.settle_ms);
    const after = await this.d.capture();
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
      response: null,
      slowMs: this.d.timeouts.slow_response_ms ?? DEFAULT_TIMEOUTS.slow_response_ms,
      quiet: null,
      firstTry: null,
    };
    // Acts whose effect must show: not a hover, Escape or wait (may be invisible) and not a browser action (Back,
    // resize: retrying one through Midscene would do something else). Only these are timed and retried.
    const timed = !mayBeInvisible(req.instruction) && !req.browser;
    if (!timed) return r;
    if (r.change !== 'none') {
      // From the input to the first look, without the plan screenshots between the act's return and its end (Rover's
      // own vision calls, not the app's time).
      r.response = this.timing(r, 'immediate', Math.max(0, Math.round(actReturned - zero + (firstLook - actEnd))), false);
    } else if (this.graceMs > 0) {
      await this.graceCheck(r, before, zero, actEnd);
    }
    // Act-outcome check, part 1 (spec §22): nothing visible changed within the grace period, whatever Midscene said.
    // Retry once with deep-locate (crop + re-locate every target): R1's false positives were clicks that missed
    // small row links.
    if (r.change === 'none') await this.retry(draft, r, req.instruction, before);
    return r;
  }

  private timing(
    r: Pick<ActRun, 'slowMs'>,
    reaction: ResponseTiming['reaction'],
    responseMs: number | null,
    graceUsed: boolean,
  ): ResponseTiming {
    return {
      reaction,
      response_ms: responseMs,
      grace_used: graceUsed,
      grace_ms: this.graceMs,
      check_ms: GRACE_CHECK_MS,
      slow_response_ms: r.slowMs,
      host_load: hostLoad(),
    };
  }

  /**
   * The grace period: a dialog or page that takes longer than settle_ms to render is not an ignored click. Check the
   * screen every GRACE_CHECK_MS (local pixel diffs against `before`, no vision calls) until it changes or `grace_ms`
   * after the act have passed; the first changed frame becomes the act's after-screenshot.
   */
  private async graceCheck(r: Running, before: Shot, zero: number, actEnd: number): Promise<void> {
    this.d.count('grace_used');
    const g = await watchForChange({
      now: () => this.d.now(),
      sleep: (ms) => this.d.sleep(ms),
      frame: () => this.d.peek(),
      changed: (f) => classifyChange(pixelDiff(before.png, f.png)) !== 'none',
      zero,
      windowStart: actEnd,
      graceMs: this.graceMs,
      lookFirst: false,
    });
    r.quiet = g.quiet ?? { png: r.after.png, ref: r.after.ref };
    if (!g.changed) return;
    this.d.store(g.changed);
    r.after = { ...g.changed, ms: r.after.ms };
    r.diff = pixelDiff(before.png, r.after.png);
    r.change = classifyChange(r.diff);
    r.response = this.timing(r, 'within_grace', g.responseMs, true);
    this.d.count('grace_changed');
  }

  /** The deep-locate retry. Its sub-steps follow the first try's; the response says whether it hit the same element. */
  private async retry(draft: StepDraft, r: Running, instruction: string, before: Shot): Promise<void> {
    r.retried = true;
    const firstAfter = r.quiet ?? { png: r.after.png, ref: r.after.ref };
    const second = await this.d.hands.act(instruction, { timeoutMs: this.d.timeouts.act_ms, deepLocate: true });
    const offset = r.substeps.length;
    for (const sub of second.mapped.substeps) r.substeps.push({ ...sub, index: sub.index + offset });
    r.actMs += second.ms;
    if (second.mapped.tokens.calls) this.d.usage(draft, 'plan', second.mapped.tokens, second.ms, second.mapped.tokens.calls);
    const shifted = { ...second.mapped, substeps: r.substeps.slice(offset) };
    const more = await this.d.planShots(draft, shifted, r.refHash, offset);
    r.passedThrough = [...r.passedThrough, ...more.passed];
    r.refHash = more.refHash;
    r.outcome = { ...second, mapped: { ...second.mapped, substeps: r.substeps } };
    if (this.d.timeouts.settle_ms > 0) await this.d.sleep(this.d.timeouts.settle_ms);
    r.after = await this.d.capture();
    r.diff = pixelDiff(before.png, r.after.png);
    r.change = classifyChange(r.diff);
    // Same element both times: the app ignored the first click for the whole grace period (second_click), or
    // didn't react at all (none). A retry elsewhere corrected a missed first click: not an app bug.
    const same = secondClickTarget(r.substeps.slice(0, offset), r.substeps.slice(offset));
    r.response = this.timing(r, !same ? 'retry_elsewhere' : r.change !== 'none' ? 'second_click' : 'none', null, this.graceMs > 0);
    if (same) r.firstTry = { png: firstAfter.png, ref: firstAfter.ref, substeps: offset };
  }

  /** Intermediate route stop: one yes/no question instead of a full describe (vision cost rule 1). */
  async cheapCheck(draft: StepDraft, after: Shot, target: { screenId: string; name: string }): Promise<CheapCheck> {
    const a = await checkSymptom(this.d.vision, after.png, `Is this the "${target.name}" screen of the app?`);
    this.d.usage(draft, 'symptom_check', a.usage, a.ms);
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
    if (v.vision) this.d.usage(draft, 'symptom_check', v.vision.usage, v.vision.ms);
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

  /** Run a browser action as one recorded sub-step. */
  private async browserAct(a: BrowserAction): Promise<ActOutcome> {
    const t0 = Date.now();
    const perform = this.d.hands.browserAction?.bind(this.d.hands);
    const r = perform
      ? await perform(a).catch((e: Error) => ({ ok: false, detail: e.message.slice(0, 300) }))
      : { ok: false, detail: 'browser actions are not available' };
    const ms = Date.now() - t0;
    const sub: SubStep = {
      index: 0,
      kind: 'action',
      status: r.ok ? 'finished' : 'failed',
      started_at: new Date(t0).toISOString(),
      duration_ms: ms,
      thought: null,
      output: r.detail,
      yaml_flow: null,
      screenshot: null,
      observation_id: null,
      locate_prompt: null,
      center: null,
      rect: null,
      action_type: a === 'back' ? 'GoBack' : 'Resize',
      typed_text: null,
      key_name: null,
      scroll: null,
      tokens: null,
      error: r.ok ? null : r.detail,
    };
    return {
      status: r.ok ? 'ok' : 'failed',
      summary: r.ok ? r.detail : null,
      error: r.ok ? null : r.detail,
      mapped: { substeps: [sub], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
      ms,
    };
  }
}
