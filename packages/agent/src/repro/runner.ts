// Repro job (SPEC §9.2, docs/reference/findings.md#repro): run a candidate path on a fresh app N times and ask the
// symptom question at the end of each attempt. Every attempt starts with the deterministic path: clicks are located
// by their content description (never by recorded position), each step waits up to the grace period for its screen,
// and the screen is checked before the trigger. When the path breaks, the attempt is redone with AI-located steps
// from the break on; if that breaks too, an optional brain-guided attempt (signed in first) reproduces from the
// reported steps. An attempt that never reaches the trigger is `inconclusive` with a reason, never `not_reproduced`.

import { execFile } from 'node:child_process';
import {
  errorMessage,
  GRACE_CHECK_MS,
  type JobAssignment,
  type LocatedAction,
  type ReplayAction,
  type ReproAttempt,
  type ReproResponse,
  type ReproStep,
  type SetupAction,
  type UsageRecord,
} from '@roverqa/shared';
import type { z } from 'zod';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import type { ControlLink } from '../host/link.js';
import { hammingDistance, imageRefFor, perceptualHash } from '../image/png.js';
import type { MaskResult } from '../masking/fields.js';
import { type CredentialHands, credentialHands } from '../masking/index.js';
import { closeWithin, type Hands } from '../runtime/hands.js';
import { inputMoment, watchForChange } from '../runtime/response-probe.js';
import { APP_RESET_TIMEOUT_MS } from '../timeouts.js';
import { newId, nowIso } from '../util/ids.js';
import { hostLoad } from '../util/load.js';
import type { VisionCaller } from '../vision/client.js';
import { carriesCredential, checkLoginScreen, credentialRefusal } from '../vision/login.js';
import { checkChangeOn, checkSymptomOn, type SymptomCheckResult, withBefore } from './gate.js';
import { asReplayDriver, parseScrollInstruction, type ReplayDriver } from './replay.js';

type Attempt = z.infer<typeof ReproAttempt>;
type Plan = NonNullable<JobAssignment['repro']>;

/** A screen further than this (64-bit dHash Hamming) from the recording after a step means the replay broke. */
export const REPLAY_BREAK_DISTANCE = 12;

/** A screenshot's ImageRef, marked when credential fields in it were blurred. */
/** An attempt's browser: credential references in and out, typed credential fields blurred (masking/hands.ts). */
type Driver = CredentialHands<ReplayDriver>;
const refFor = (shot: MaskResult) => imageRefFor(shot.png, { masked: shot.masked });

/** Pointer actions: replayed at the located position of `locate_prompt`, never at the recorded one. */
const POINTER = new Set(['Tap', 'DoubleClick', 'RightClick', 'Hover', 'DragAndDrop']);

/** Inconclusive reasons shown on the finding (docs/reference/findings.md#repro). */
export const WRONG_SCREEN = 'route ended on the wrong screen';
export const SIGN_IN_FAILED = "couldn't get past sign-in";
/** A date / time input didn't take the intended value, so the path didn't do what the recording did. */
export const TYPED_VALUE = 'a typed value did not stick';

export interface BrainRepro {
  /** Drive the app with the brain from the reported steps; resolves when the brain is done. Uses `hands`. */
  run(hands: Hands, plan: Plan): Promise<{ ok: boolean; note: string | null }>;
}

export interface ReproDeps {
  assignment: JobAssignment;
  link: ControlLink;
  agentId: string | null;
  vision: VisionCaller;
  /** A fresh browser on the app (started). Called once per attempt. */
  makeHands: () => Promise<Hands>;
  /** Reset the app to its seeded state; default: POST/GET reset.url, or run reset.command. */
  resetApp?: (reset: Plan['reset']) => Promise<void>;
  brain?: BrainRepro | null;
  settleMs?: number;
  log?: (msg: string) => void;
  isStopped?: () => boolean;
  /** Why the job was ended from inside (the vision endpoint is down), or null: the job then ends `failed` with it. */
  ending?: () => string | null;
  /** Clock and sleep for response measurements (tests pass fake ones). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Host load (1-minute load average per CPU) for response measurements; default: this host's (tests pass fake ones). */
  hostLoad?: () => number;
}

type ResponseCheck = NonNullable<Plan['response_check']>;

/**
 * Does one replay's measurement show the timing finding? `slow_response`: the first change came at or after the
 * threshold (or never, within the grace period); `no_reaction`: nothing changed within the grace period;
 * `first_click`: the first click changed nothing within the grace period and a second click on the same element did.
 * false: the element reacted normally (or, first_click, late: a slow response). null: the measurement decides
 * nothing (a first-click replay without a second click, or where neither click changed anything).
 */
export function responseReproduces(check: ResponseCheck, r: Pick<ReproResponse, 'response_ms' | 'second_click_ms'>): boolean | null {
  if (check.kind === 'slow_response') return r.response_ms === null || r.response_ms >= check.slow_response_ms;
  if (check.kind === 'no_reaction') return r.response_ms === null;
  if (r.response_ms !== null) return false;
  return r.second_click_ms == null ? null : true;
}

/** Why a first-click replay is inconclusive: neither click changed anything. */
export const NEITHER_CLICK = 'neither the first nor a second click changed the screen within the grace period (no reaction)';
/** "No change" without proof of the target: the replay may have clicked the wrong thing. */
export const MISCLICK = 'misclick not ruled out: the trigger screen or the element located by its description is not proven';
/** The element changed after the grace period, before a second click: a slow response; no second click was made. */
export const LATE_REACTION = 'reacted after the grace period (slow response); no second click';
/** Before a second click: the element wasn't found again where the first click hit it. */
export const NOT_RELOCATED = 'the element was not found again where the first click hit it; no second click';

/** Why a reproduction measured on a busy host doesn't count. */
export function hostBusy(load: number): string {
  return `host busy (load ${load.toFixed(2)} per CPU); measured times not counted`;
}

/** Is `p` on the element the first click hit (its rect; without one, within 24 px of where it was)? */
function inRect(p: [number, number], r: LocatedAction['rect'], was: [number, number]): boolean {
  if (r) return p[0] >= r.left && p[0] <= r.left + r.width && p[1] >= r.top && p[1] <= r.top + r.height;
  return Math.hypot(p[0] - was[0], p[1] - was[1]) <= 24;
}

/** The vision question after a second click: did it produce what the first click should have? */
export function secondClickQuestion(element: string, expected: string): string {
  const want = expected.trim() ? `the expected result (${expected.trim()})` : 'the effect a click on it should have';
  return `The left image is the screen before clicking ${JSON.stringify(element)}; the right one after clicking it twice. Does the right image show ${want}, beyond a focus ring or hover highlight?`;
}

/** The trigger's located pointer action: what to click again for a second click. */
type Target = { action: ReplayAction; prompt: string; center: [number, number]; rect: LocatedAction['rect'] };

export interface ReproJobResult {
  status: 'completed' | 'failed' | 'cancelled';
  attempts: Attempt[];
  detail: string;
}

/** Reset the app by URL (POST, or GET when POST is not allowed) or command; both give up after `timeoutMs`. */
export async function defaultResetApp(reset: Plan['reset'], timeoutMs = APP_RESET_TIMEOUT_MS): Promise<void> {
  if (reset.url) {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      let res = await fetch(reset.url, { method: 'POST', signal });
      if (res.status === 405) res = await fetch(reset.url, { signal });
      if (!res.ok) throw new Error(`app reset ${reset.url} answered ${res.status}`);
    } catch (e) {
      if (signal.aborted) throw new Error(`app reset ${reset.url}: no answer within ${timeoutMs / 1000} s`);
      throw e;
    }
  } else if (reset.command) {
    await new Promise<void>((resolve, reject) =>
      execFile('/bin/sh', ['-c', reset.command!], { timeout: timeoutMs }, (e) => (e ? reject(e) : resolve())),
    );
  }
}

/** A path break: the step that couldn't run, or the trigger's screen check (`wrongScreen`). */
type Break = { at: number; why: string; wrongScreen?: boolean };
/** `diverged`: the first step whose screen didn't match the recording (soft: transient toasts, focus rings). */
type StepRun = { ok: true; diverged: { at: number; why: string } | null } | ({ ok: false } & Break);
type Verdict = Pick<Attempt, 'outcome' | 'vision_check' | 'response' | 'reason'>;

/** Reason of an attempt whose symptom question got no clear yes or no. */
export const UNCLEAR_ANSWER = 'vision answer unclear';

/**
 * The symptom question's answer as an attempt outcome. Only a clear "no" is `not_reproduced`; an unclear answer
 * (empty, garbled, neither yes nor no) says nothing about the bug, so it is `inconclusive` with the model's words.
 */
export function symptomOutcome(vc: Attempt['vision_check']): Pick<Attempt, 'outcome' | 'reason'> {
  if (vc?.answer === 'yes') return { outcome: 'reproduced' };
  if (vc?.answer === 'no') return { outcome: 'not_reproduced' };
  return { outcome: 'inconclusive', reason: `${UNCLEAR_ANSWER}: ${vc?.explanation ?? 'no answer'}`.slice(0, 300) };
}

export class ReproRunner {
  /** Screenshot right before the trigger step of the current attempt (before/after symptom check). */
  private beforeTrigger: MaskResult | null = null;
  /** Change symptoms: the "before" image, right after the step marked `capture_before` (else `beforeTrigger`). */
  private captured: MaskResult | null = null;
  /** Where the current attempt's content-located actions landed (data only). */
  private located: LocatedAction[] = [];
  /** The trigger's measured response in the current attempt (plans with a response_check). */
  private measured: Attempt['response'] = null;
  /** The trigger's screen matched the recording before the trigger (proof of the target, with `target`). */
  private screenOk = false;
  /** Before a second click, the element wasn't found again where the first click hit it. */
  private relocateFailed = false;
  /** The trigger's last pointer action, located by its content description in the current attempt. */
  private target: Target | null = null;
  private plan: Plan;

  constructor(private readonly d: ReproDeps) {
    this.plan = d.assignment.repro!;
  }

  private log(m: string) {
    this.d.log?.(`repro ${this.plan.finding_id}: ${m}`);
  }

  private get creds() {
    return this.d.assignment.credentials;
  }

  /**
   * The brain-guided fallback, for confirmation repros only. A `shorten` job tests one candidate path of the repro
   * cause analysis: reproducing from the reported steps instead would prove nothing about that path.
   */
  private get brain(): BrainRepro | null {
    // Timing findings and second-click suspects are decided by measuring the trigger, which a brain-guided attempt can't do.
    return this.plan.purpose === 'shorten' || this.plan.response_check ? null : (this.d.brain ?? null);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private sleep(ms: number): Promise<void> {
    return (this.d.sleep ?? ((n: number) => new Promise<void>((r) => setTimeout(r, n))))(ms);
  }

  private get graceMs(): number {
    return this.d.assignment.timeouts.grace_ms ?? 0;
  }

  /**
   * The grace period after a step (the agent's rule, docs/findings.md#slow-response-and-no-reaction): look every
   * GRACE_CHECK_MS until the screen is the recorded one (`expected`), or, without a recording, until it changed from
   * `before`; at most `grace_ms`. Returns the last frame.
   */
  private async graceWait(h: Driver, before: Buffer | null, expected: string | null): Promise<MaskResult> {
    const t0 = this.now();
    for (;;) {
      const frame = await h.maskedShot();
      const done = expected
        ? hammingDistance(perceptualHash(frame.png), expected) <= REPLAY_BREAK_DISTANCE
        : !before || classifyChange(pixelDiff(before, frame.png)) !== 'none';
      const elapsed = this.now() - t0;
      if (done || elapsed >= this.graceMs || this.d.isStopped?.()) return frame;
      await this.sleep(Math.min(GRACE_CHECK_MS, this.graceMs - elapsed));
    }
  }

  /** Locate a content description, looking again within the grace period (a list that is still loading). */
  private async locate(h: Driver, prompt: string): Promise<{ center: [number, number]; rect: LocatedAction['rect'] } | null> {
    const t0 = this.now();
    for (;;) {
      const at = await h.locate(prompt);
      const elapsed = this.now() - t0;
      if (at || elapsed >= this.graceMs || this.d.isStopped?.()) return at;
      await this.sleep(Math.min(GRACE_CHECK_MS * 2, this.graceMs - elapsed));
    }
  }

  /**
   * Can the step be replayed without a model planning it? Every pointer action needs a content description to locate
   * (a drag also its drop target); a step that lacks one runs as an AI step from its instruction, never by position.
   */
  private static locatable(actions: ReplayAction[]): boolean {
    return (
      actions.length > 0 &&
      actions.every((a) => !POINTER.has(a.action_type) || (!!a.locate_prompt && (a.action_type !== 'DragAndDrop' || !!a.to_locate_prompt)))
    );
  }

  /**
   * One recorded action at the place its description is found now. Keys, waits and typing into the focused field
   * need no locate; a scroll without a description scrolls the page. Returns an error when the target isn't there.
   */
  private async performLocated(h: Driver, a: ReplayAction, step: number): Promise<string | Target | null> {
    if (!a.locate_prompt) {
      await h.perform({ ...a, center: null, to: null });
      return null;
    }
    const at = await this.locate(h, a.locate_prompt);
    if (!at) return `couldn't find ${JSON.stringify(a.locate_prompt)} on the screen`;
    let to: [number, number] | null = null;
    if (a.action_type === 'DragAndDrop') {
      const drop = await this.locate(h, a.to_locate_prompt!);
      if (!drop) return `couldn't find ${JSON.stringify(a.to_locate_prompt)} on the screen`;
      to = drop.center;
    }
    await h.perform({ ...a, center: at.center, to });
    if (step >= 0)
      this.located.push({ step, action_type: a.action_type, locate_prompt: a.locate_prompt, center: at.center, rect: at.rect ?? null });
    return POINTER.has(a.action_type) ? { action: a, prompt: a.locate_prompt, center: at.center, rect: at.rect ?? null } : null;
  }

  /**
   * Measure the trigger's response like the agent's grace period: compare the screen with the one before the trigger
   * every `check_ms`, from `t0` (the trigger's click) until it changes or `grace_ms` have passed.
   */
  private async measure(h: Driver, before: Buffer, t0: number, c: ResponseCheck): Promise<number | null> {
    const r = await watchForChange({
      now: () => this.now(),
      sleep: this.d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))),
      frame: () => h.screenshot(),
      changed: (frame) => classifyChange(pixelDiff(before, frame)) !== 'none',
      zero: t0,
      windowStart: t0,
      graceMs: c.grace_ms,
      checkMs: c.check_ms,
      lookFirst: true,
    });
    return r.responseMs;
  }

  /** A layer-3 setup action (wait, reload, scroll, act): performed as described, never replayed from a recording. */
  private async runSetup(h: Driver, a: SetupAction): Promise<string | null> {
    switch (a.kind) {
      case 'wait': {
        // In short slices, so a stop doesn't wait out a long wait.
        const end = Date.now() + (a.wait_ms ?? 0);
        while (Date.now() < end) {
          if (this.d.isStopped?.()) return 'stopped';
          await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
        }
        return null;
      }
      case 'reload': {
        if (!h.browserAction) return 'these hands cannot reload the page';
        const r = await h.browserAction('reload');
        return r.ok ? null : r.detail;
      }
      case 'scroll':
        await h.scroll(a.scroll?.direction ?? 'down', a.scroll?.to_end ? 'to_end' : 'page');
        return null;
      case 'act': {
        const out = await h.act(a.instruction, { timeoutMs: this.d.assignment.timeouts.act_ms });
        return out.status === 'failed' ? `setup step failed: ${out.error ?? 'unknown'}` : null;
      }
    }
  }

  /**
   * A step that would type a credential outside the sign-in preamble (which runs right after a reset, on the fresh
   * app) runs only on the sign-in form: a recorded step can have typed one elsewhere (a sign-in hop replayed while
   * signed in). Returns an error when the screen isn't the sign-in form, before anything is typed.
   */
  private async credentialGate(h: Driver, s: ReproStep, index: number): Promise<string | null> {
    if (index < 0 || s.role === 'preamble') return null;
    const texts = [s.instruction, s.setup?.instruction, ...(s.actions ?? []).map((a) => a.text)];
    if (!carriesCredential(...texts)) return null;
    const a = await checkLoginScreen(this.d.vision, await h.screenshot());
    this.d.link.sendDurable('usage', { records: [this.usage('symptom_check', a.usage, a.ms)] });
    return a.ok ? null : credentialRefusal(a.explanation);
  }

  /** One path step: a setup action, a scroll, its recorded actions (located), or an AI step from its instruction. */
  private async runStep(h: Driver, s: ReproStep, ai: boolean, index: number): Promise<string | null> {
    const refused = await this.credentialGate(h, s, index);
    if (refused) return refused;
    if (s.setup) return this.runSetup(h, s.setup);
    const scroll = parseScrollInstruction(s.instruction);
    if (scroll) {
      await h.scroll(scroll.direction, scroll.amount);
      return null;
    }
    // The trigger of a timing finding or a second-click suspect: measure its response instead of the grace wait.
    const check = s.trigger ? (this.plan.response_check ?? null) : null;
    // Without the screen before it, the trigger's response can't be measured; judging it by the symptom question
    // instead would answer a timing question from one still image.
    if (check && !this.beforeTrigger) return 'no screenshot before the trigger: its response cannot be measured';
    const loadBefore = check ? this.load() : 0;
    const first = await this.perform(h, s, ai, index);
    if (typeof first === 'string') return first;
    if (!check) return null;
    const before = this.beforeTrigger!.png;
    this.target = first.target ?? null;
    const response_ms = await this.measure(h, before, first.t0, check);
    const m: ReproResponse = {
      response_ms,
      grace_ms: check.grace_ms,
      check_ms: check.check_ms,
      proof: { screen: this.screenOk, located: !!this.target },
    };
    this.measured = m;
    // A second-click suspect whose first click changed nothing for the grace period: click the same element again,
    // as discovery did, and measure that too. Only with proof of the target (else "no change" may be a misclick), and
    // only when the element is still as it was: a first click that was merely slow would be undone (a toggle) or
    // repeated (a submit) by a second one.
    if (check.kind === 'first_click' && response_ms === null && m.proof!.screen && this.target) {
      const t = this.target;
      const now = await h.screenshot();
      const changed =
        classifyChange(pixelDiff(before, now)) !== 'none' || (!!t.rect && classifyChange(pixelDiff(before, now, t.rect)) !== 'none');
      if (changed) {
        m.response_ms = Math.max(check.grace_ms + 1, Math.round(this.now() - first.t0));
      } else {
        const at = await h.locate(t.prompt);
        if (at && inRect(at.center, t.rect ?? null, t.center)) {
          const t0 = this.now();
          await h.perform({ ...t.action, center: at.center, to: null });
          m.second_click_ms = await this.measure(h, before, t0, check);
        } else {
          this.relocateFailed = true;
        }
      }
    }
    m.host_load = Math.max(loadBefore, this.load());
    return null;
  }

  /** This host's load per CPU, for a response measurement. */
  private load(): number {
    return (this.d.hostLoad ?? hostLoad)();
  }

  /**
   * A step's actions, located by description, or as an AI step. Returns the input moment of the last one (`t0`: a
   * located action's start; an AI step's from its dump, see `inputMoment`), or an error.
   */
  private async perform(h: Driver, s: ReproStep, ai: boolean, index: number): Promise<{ t0: number; target?: Target | null } | string> {
    const actions = s.actions ?? [];
    let t0 = this.now();
    if (!ai && ReproRunner.locatable(actions)) {
      let target: Target | null = null;
      for (const a of actions) {
        t0 = this.now();
        const r = await this.performLocated(h, a, index);
        if (typeof r === 'string') return r;
        // The last action decides: a key press after the click leaves no single element to prove.
        target = r;
      }
      return { t0, target };
    }
    // No recorded actions (a map hop learned without them) or a pointer action without a description: AI step.
    const actStart = this.now();
    const out = await h.act(s.instruction, { timeoutMs: this.d.assignment.timeouts.act_ms });
    if (out.status === 'failed') return `AI step failed: ${out.error ?? 'unknown'}`;
    return { t0: inputMoment(out, actStart, this.now()) };
  }

  /**
   * Drive the path. A step that can't run is a hard break, and so is a trigger whose screen isn't the recorded one
   * (checked within the grace period). A screen that differs from the recording after another step is only noted
   * (the first one): the attempt goes on, and the divergence matters only if the symptom then isn't there.
   */
  private async drive(h: Driver, aiFrom: number | null): Promise<StepRun> {
    const path = this.plan.path;
    this.beforeTrigger = null;
    this.captured = null;
    this.measured = null;
    this.located = [];
    this.screenOk = false;
    this.target = null;
    this.relocateFailed = false;
    let diverged: { at: number; why: string } | null = null;
    for (let i = 0; i < path.length; i++) {
      if (this.d.isStopped?.()) return { ok: false, at: i, why: 'stopped' };
      const s = path[i]!;
      if (s.trigger) {
        // The route has to end on the screen the trigger was recorded on; anywhere else proves nothing.
        const want = s.from_screen?.phash ?? null;
        const frame = want ? await this.graceWait(h, null, want) : await h.maskedShot().catch(() => null);
        if (want && frame && hammingDistance(perceptualHash(frame.png), want) > REPLAY_BREAK_DISTANCE) {
          const name = s.from_screen?.name ? ` (expected ${s.from_screen.name})` : '';
          return { ok: false, at: diverged?.at ?? i, why: `${WRONG_SCREEN}${name}`, wrongScreen: true };
        }
        // Screen right before the trigger, for the before/after symptom comparison.
        this.beforeTrigger = frame;
        this.screenOk = !!(want && frame);
      }
      const before = s.trigger ? (this.beforeTrigger?.png ?? null) : await h.screenshot().catch(() => null);
      let err: string | null;
      try {
        err = await this.runStep(h, s, aiFrom !== null && i >= aiFrom, i);
      } catch (e) {
        err = errorMessage(e);
      }
      if (err) return { ok: false, at: i, why: err };
      if (s.trigger && this.measured) continue;
      const after = await this.graceWait(h, before, s.trigger ? null : (s.expected_phash ?? null));
      if (s.capture_before) this.captured = after;
      if (!diverged && !s.trigger && s.expected_phash) {
        const dist = hammingDistance(perceptualHash(after.png), s.expected_phash);
        if (dist > REPLAY_BREAK_DISTANCE)
          diverged = { at: i, why: `screen after step ${i + 1} differs from the recording (distance ${dist})` };
      }
    }
    return { ok: true, diverged };
  }

  /** Sign in on a fresh app (the plan's setup preamble) before a brain-guided attempt. Returns an error, or null. */
  private async signIn(h: Driver): Promise<string | null> {
    for (const s of this.plan.setup ?? []) {
      const before = await h.screenshot().catch(() => null);
      let err = await this.runStep(h, s, false, -1).catch((e: Error) => e.message);
      // A sign-in field that moved: once more as an AI step.
      if (err) err = await this.runStep(h, s, true, -1).catch((e: Error) => e.message);
      if (err) return `${s.instruction}: ${err}`;
      await this.graceWait(h, before, s.expected_phash ?? null);
    }
    return null;
  }

  /** Why an attempt that broke never reached the trigger. */
  private reasonFor(b: Break): string {
    const s = this.plan.path[b.at];
    if (b.wrongScreen) return WRONG_SCREEN;
    if (s?.role === 'preamble') return SIGN_IN_FAILED;
    return `replay broke at step ${b.at + 1}: ${b.why}`.slice(0, 300);
  }

  private usage(purpose: UsageRecord['purpose'], u: { input: number; output: number }, ms: number): UsageRecord {
    const a = this.d.assignment;
    return {
      id: newId('usage'),
      project_id: a.job.project_id,
      at: nowIso(),
      source: 'vision',
      purpose,
      model: a.vision.insight.model,
      agent_id: this.d.agentId,
      job_id: a.job.id,
      session_id: null,
      persona_id: a.persona.id,
      step_id: null,
      vision_endpoint_id: a.vision.insight.id,
      input_tokens: u.input,
      output_tokens: u.output,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      image_count: 1,
      duration_ms: Math.max(0, Math.round(ms)),
      cost_usd: null,
    };
  }

  /**
   * The verdict of a driven path. A timing finding or a second-click suspect by its measurement, which counts only
   * with proof of the target and a vision check of the same replay (`timingVerdict`); anything else by the symptom
   * question on the final screen.
   */
  private async verdict(h: Driver): Promise<Verdict> {
    const c = this.plan.response_check ?? null;
    const m = this.measured;
    this.measured = null;
    if (c && m) {
      const v = await this.timingVerdict(h, c, m);
      this.beforeTrigger = null;
      this.captured = null;
      // A busy host makes any app slow: a reproduction measured there proves nothing (retried later).
      if (v.outcome === 'reproduced' && c.max_host_load !== undefined && (m.host_load ?? 0) > c.max_host_load)
        return { ...v, outcome: 'inconclusive', reason: hostBusy(m.host_load!), response: { ...m, host_busy: true } };
      return v;
    }
    if (this.plan.symptom_kind === 'change' && !(this.captured ?? this.beforeTrigger))
      return { outcome: 'inconclusive', reason: 'no before image for the change symptom', vision_check: null };
    const vc = await this.check(h);
    return { ...symptomOutcome(vc), vision_check: vc, ...(m ? { response: m } : {}) };
  }

  /**
   * A measured trigger. "No change within the grace period" is also what a misclick looks like (dead space, the
   * wrong screen, a disabled element), so it counts only with proof: the trigger screen matched and the element was
   * located by its description. first_click: the second click on the re-located element must produce the expected
   * result (vision, before vs after). no_reaction (and a slow response that never changed): the element must look
   * visible and enabled before the click (vision). A vision "no" on the same replay is a conflict: inconclusive.
   * A normal (or late) reaction is not_reproduced, also only with proof: without it the reaction may be another
   * element's.
   */
  private async timingVerdict(h: Driver, c: ResponseCheck, m: ReproResponse): Promise<Verdict> {
    const byTime = responseReproduces(c, m);
    const out = (outcome: Verdict['outcome'], reason?: string, vc: Attempt['vision_check'] = null): Verdict => ({
      outcome,
      vision_check: vc,
      response: m,
      ...(reason ? { reason } : {}),
    });
    // Without proof of the target a measurement says nothing either way: a normal reaction may be another element's
    // (an AI step, a click that landed elsewhere), so it is no more "not reproduced" than "no change" is reproduced.
    const proven = !!m.proof?.screen && !!m.proof.located;
    if (!proven) return out('inconclusive', MISCLICK);
    if (c.kind === 'first_click' && m.response_ms !== null && m.response_ms > c.grace_ms) return out('not_reproduced', LATE_REACTION);
    if (byTime === false) return out('not_reproduced');
    if (byTime === null) return out('inconclusive', this.relocateFailed ? NOT_RELOCATED : NEITHER_CLICK);
    // A slow response the screen did show (it changed, late): the click hit something that reacts.
    if (c.kind === 'slow_response' && m.response_ms !== null) return out('reproduced');
    const t = this.target!;
    const before = this.beforeTrigger!;
    let vc: Attempt['vision_check'];
    try {
      vc =
        c.kind === 'first_click'
          ? await this.askChange(h, before, secondClickQuestion(t.prompt, this.plan.expected))
          : await this.askEnabled(before, t);
    } catch (e) {
      return out('inconclusive', `vision check failed: ${errorMessage(e)}`.slice(0, 300));
    }
    if (vc?.answer === 'yes') return out('reproduced', undefined, vc);
    m.conflict =
      c.kind === 'first_click'
        ? 'the second click changed the screen, but not into the expected result'
        : `the element ${vc?.answer === 'no' ? 'looks disabled or is not visible' : 'could not be judged'}: not counted as no reaction`;
    return out('inconclusive', m.conflict, vc);
  }

  /** Before (right before the first click) vs now, in one vision question. */
  private async askChange(h: Driver, before: MaskResult, question: string): Promise<Attempt['vision_check']> {
    const now = await h.maskedShot();
    const shot = refFor(now);
    this.d.link.putBlob(shot.sha256, now.png, shot.mime);
    const r = await checkChangeOn(this.d.vision, { png: now.png, ref: shot }, { png: before.png, ref: refFor(before) }, question);
    return this.uploaded(r);
  }

  /** On the screen right before the click: is the element there and does it look enabled? */
  private async askEnabled(before: MaskResult, t: Target): Promise<Attempt['vision_check']> {
    const shot = refFor(before);
    this.d.link.putBlob(shot.sha256, before.png, shot.mime);
    const q = `Is ${JSON.stringify(t.prompt)} visible on this screen, and does it look enabled (not greyed out, not disabled, not covered)?`;
    const r = await checkSymptomOn(this.d.vision, before.png, shot, q, t.rect ?? null, null, {
      decisionOnFull: this.d.assignment.vision.cost.symptom_decision_on_full,
    });
    return this.uploaded(r);
  }

  /** Upload a check's images and usage; returns the check. */
  private uploaded(r: SymptomCheckResult): Attempt['vision_check'] {
    this.d.link.putBlob(r.check.image.sha256, r.png, r.check.image.mime);
    const b = r.check.before_image;
    if (b && r.beforePng) this.d.link.putBlob(b.sha256, r.beforePng, b.mime);
    this.d.link.sendDurable('usage', { records: r.calls.map((c) => this.usage('symptom_check', c.usage, c.ms)) });
    return r.check;
  }

  /**
   * The symptom question on the final screen. static: on the full screenshot (legacy: crop first when the region is
   * known); the screen before the trigger is attached as evidence, never asked about. change: before and after in one
   * question, where an unchanged screen is the evidence.
   */
  private async check(h: Driver): Promise<Attempt['vision_check']> {
    const now = await h.maskedShot();
    const png = now.png;
    const shot = refFor(now);
    this.d.link.putBlob(shot.sha256, png, shot.mime);
    const bpng = this.plan.symptom_kind === 'change' ? (this.captured ?? this.beforeTrigger) : this.beforeTrigger;
    this.beforeTrigger = null;
    this.captured = null;
    const before = bpng ? { png: bpng.png, ref: refFor(bpng) } : null;
    let r: SymptomCheckResult;
    if (this.plan.symptom_kind === 'change' && before) {
      r = await checkChangeOn(this.d.vision, { png, ref: shot }, before, this.plan.symptom_check);
    } else {
      const decisionOnFull = this.d.assignment.vision.cost.symptom_decision_on_full;
      // Static: the before screen is evidence only, never a rejection ("already visible before the trigger" does not
      // apply to a replay; it threw away replays that showed the bug).
      r = withBefore(
        await checkSymptomOn(this.d.vision, png, shot, this.plan.symptom_check, this.plan.crop_hint?.rect ?? null, null, {
          decisionOnFull,
        }),
        before,
      );
    }
    if (r.check.image.sha256 !== shot.sha256) this.d.link.putBlob(r.check.image.sha256, r.png, r.check.image.mime);
    const b = r.check.before_image;
    if (b && r.beforePng) this.d.link.putBlob(b.sha256, r.beforePng, b.mime);
    this.d.link.sendDurable('usage', { records: r.calls.map((c) => this.usage('symptom_check', c.usage, c.ms)) });
    return r.check;
  }

  private async fresh(): Promise<Driver> {
    await (this.d.resetApp ?? defaultResetApp)(this.plan.reset);
    // The attempt's one credential seam: references in and out, and every screenshot (evidence, vision checks, the
    // brain-guided fallback on the same browser) with typed credential fields blurred, as in a discovery session.
    return credentialHands(asReplayDriver(await this.d.makeHands(), this.d.settleMs ?? 0), this.creds);
  }

  /**
   * One attempt, always from the deterministic path on a fresh app: replay → (broken) AI steps from the break →
   * (broken) brain, signed in first. A break with nothing left to try is `inconclusive` with the reason.
   */
  async attempt(index: number): Promise<Attempt> {
    const started = nowIso();
    const base = { id: newId('reproAttempt'), job_id: this.d.assignment.job.id, index, started_at: started };
    const done = (p: Pick<Attempt, 'mode' | 'note' | 'outcome' | 'failed_at_step' | 'vision_check' | 'response' | 'reason'>): Attempt => ({
      ...base,
      ...p,
      ...(this.located.length && p.mode !== 'brain' ? { located: this.located } : {}),
      ended_at: nowIso(),
    });
    // A date / time input that didn't take the intended value: the path didn't do what the recording did, so a
    // symptom that wasn't seen says nothing about the bug.
    const typed = <P extends Pick<Attempt, 'outcome' | 'reason'>>(h: Hands, p: P): P => {
      const m = h.takeTypedMismatches?.() ?? [];
      if (!m.length || p.outcome !== 'not_reproduced') return p;
      return { ...p, outcome: 'inconclusive', reason: `${TYPED_VALUE}: ${m[0]}`.slice(0, 300) };
    };
    let mode: 'replay' | 'ai_steps' = 'replay';
    let aiFrom: number | null = null;
    let lastBreak: { at: number; why: string } | null = null;
    const viaBrain = async (h: Driver, brk: Break): Promise<Attempt> => {
      const brain = { mode: 'brain' as const, failed_at_step: brk.at, vision_check: null };
      // A fresh app is signed out: sign in before the brain starts, as the reporting session did.
      const signedOut = await this.signIn(h);
      if (signedOut) return done({ ...brain, note: signedOut, outcome: 'inconclusive', reason: SIGN_IN_FAILED });
      const b = await this.brain!.run(h, this.plan);
      if (!b.ok)
        return done({
          ...brain,
          note: b.note,
          outcome: b.note === 'stopped' ? 'error' : 'inconclusive',
          reason: `${this.reasonFor(brk)}; the brain-guided attempt didn't get there either${b.note ? ` (${b.note})` : ''}`.slice(0, 300),
        });
      // A brain-guided attempt has no before frame: a change symptom can't be judged from it.
      if (this.plan.symptom_kind === 'change')
        return done({ ...brain, note: b.note, outcome: 'inconclusive', reason: 'no before image for the change symptom' });
      this.beforeTrigger = null;
      const vc = await this.check(h);
      return done(
        typed(h, {
          ...brain,
          note: `replay and AI steps broke at step ${brk.at + 1}; brain-guided`,
          ...symptomOutcome(vc),
          failed_at_step: null,
          vision_check: vc,
        }),
      );
    };
    for (;;) {
      let h: Driver | null = null;
      try {
        h = await this.fresh();
        const r = await this.drive(h, mode === 'ai_steps' ? aiFrom : null);
        if (r.ok) {
          const v = await this.verdict(h);
          const notSeen = v.outcome === 'not_reproduced' || (v.outcome === 'inconclusive' && v.reason?.startsWith(UNCLEAR_ANSWER));
          if (notSeen && r.diverged && (mode === 'replay' || this.brain)) {
            // Not seen (or not judged), and the path went off the recording: treat it as a break and fall back.
            lastBreak = r.diverged;
            this.log(`${mode} diverged at step ${r.diverged.at + 1} and the symptom wasn't seen: ${r.diverged.why}`);
            if (mode === 'replay') {
              aiFrom = r.diverged.at;
              mode = 'ai_steps';
              continue;
            }
            await closeWithin(h, undefined, (m) => this.log(m));
            h = await this.fresh();
            return await viaBrain(h, r.diverged);
          }
          const note = lastBreak
            ? `replay broke at step ${lastBreak.at + 1} (${lastBreak.why}); AI-located from there`
            : r.diverged
              ? `${r.diverged.why}; went on`
              : null;
          return done(typed(h, { mode, note, failed_at_step: null, ...v }));
        }
        if (r.why === 'stopped') return done({ mode, note: 'stopped', outcome: 'error', failed_at_step: r.at, vision_check: null });
        lastBreak = r;
        this.log(`${mode} broke at step ${r.at + 1}: ${r.why}`);
        if (mode === 'replay') {
          // Redo from a fresh app with AI-located steps from the break on (the step before it may have misled us).
          aiFrom = Math.max(0, r.at);
          mode = 'ai_steps';
          continue;
        }
        if (this.brain) {
          await closeWithin(h, undefined, (m) => this.log(m));
          h = await this.fresh();
          return await viaBrain(h, r);
        }
        return done({ mode, note: r.why, outcome: 'inconclusive', reason: this.reasonFor(r), failed_at_step: r.at, vision_check: null });
      } catch (e) {
        return done({ mode, note: errorMessage(e).slice(0, 500), outcome: 'error', failed_at_step: null, vision_check: null });
      } finally {
        if (h) await closeWithin(h, undefined, (m) => this.log(m));
      }
    }
  }

  async run(): Promise<ReproJobResult> {
    const a = this.d.assignment;
    const { link } = this.d;
    link.sendDurable('job.accepted', { job_id: a.job.id });
    link.sendDurable('job.status', { job_id: a.job.id, status: 'running', detail: null });
    const attempts: Attempt[] = [];
    for (let i = 0; i < this.plan.attempts; i++) {
      if (this.d.isStopped?.()) break;
      const at = await this.attempt(i);
      attempts.push(at);
      link.sendDurable('repro.result', { finding_id: this.plan.finding_id, attempt: at });
      this.log(`attempt ${i + 1}/${this.plan.attempts}: ${at.outcome} (${at.mode})${at.note ? ` ${at.note}` : ''}`);
    }
    const n = attempts.filter((x) => x.outcome === 'reproduced').length;
    const down = this.d.ending?.() ?? null;
    const detail = down ?? `${n}/${attempts.length} attempts reproduced`;
    const status = down ? 'failed' : this.d.isStopped?.() ? 'cancelled' : 'completed';
    link.sendDurable('job.status', { job_id: a.job.id, status, detail });
    return { status, attempts, detail };
  }
}
