// Verification job (docs/reference/engine-contract.md#verification-plan): replay one strategy of an engine's plan,
// `strategy.attempts` times, each on a fresh app (the stateless rule). An attempt: fresh app → setup → the strategy's
// path (every step located by its content description, never at a recorded position) → the before-state check → the
// trigger, measured and settled → the plan's conditions. Each attempt goes to control as a durable `verify.attempt`
// frame, each replayed step as an `action.fact` (source `replay`, with the plan's id). A step that breaks ends the
// attempt with where it broke; what to try next (another strategy, a repair) is the engine's call, not the agent's.
import {
  errorMessage,
  GRACE_CHECK_MS,
  type ImageRef,
  type InfraError,
  infraErrorLine,
  isKnownCondition,
  type JobAssignment,
  type KnownVerifyCondition,
  type ReproPhase,
  type ReproStep,
  type UsageRecord,
  type VerifyAssignment,
  type VerifyAttempt,
  type VerifyCondition,
  type VerifyConditionResult,
} from '@roverqa/shared';
import type { ResetFn } from '../app-reset.js';
import {
  type BrowserPort,
  type ClickTarget,
  parseScrollInstruction,
  type ReplayDriver,
  type SharedHands,
  type Shot,
  sameScreen,
} from '../hands/index.js';
import type { ControlLink } from '../host/link.js';
import { type StepAct, sendReplayFact } from '../repro/facts.js';
import { checkChangeOn, checkSymptomOn, type SymptomCheckResult } from '../repro/gate.js';
import { performStep, replayHands } from '../repro/step.js';
import { nowIso } from '../util/ids.js';
import { hostLoad } from '../util/load.js';
import { jobUsageScope, usageRecord } from '../util/usage.js';
import type { VisionCaller } from '../vision/client.js';
import { carriesCredential, checkLoginScreen, credentialRefusal } from '../vision/login.js';
import { type AskVision, checkConditions, type TriggerEvidence } from './conditions.js';
import { freshApp } from './fresh.js';

type Driver = SharedHands<ReplayDriver>;
type Plan = VerifyAssignment['plan'];
type Code = NonNullable<VerifyAttempt['reason_code']>;

export interface VerifyDeps {
  assignment: JobAssignment & { verify: VerifyAssignment };
  link: ControlLink;
  agentId: string | null;
  vision: VisionCaller;
  /** A fresh browser on the app (started). Called once per attempt. */
  makeHands: () => Promise<BrowserPort>;
  /** Runs a configured reset; default: POST/GET the reset URL, or run the reset command. */
  resetApp?: ResetFn;
  /** The plan replays on this container's own app (App inside the agent): fresh once without a reset. */
  ownApp?: boolean;
  settleMs?: number;
  log?: (msg: string) => void;
  isStopped?: () => boolean;
  /** Why the job was ended from inside (the vision endpoint is down), or null: the job then ends with it. */
  ending?: () => string | null;
  /** The refusal that ended the job (vision/outage.ts `infra`): the job ends `blocked` with it instead of `failed`. */
  blockedBy?: () => InfraError | null;
  /** The last model call's refusal, null once the service answered again (vision/outage.ts `last`). */
  refusal?: () => InfraError | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  hostLoad?: () => number;
}

export interface VerifyJobResult {
  status: 'completed' | 'failed' | 'cancelled' | 'blocked';
  attempts: VerifyAttempt[];
  detail: string;
  /** Status `blocked`: the refusal. */
  infra?: InfraError | null;
}

/** Inconclusive for reasons a refusal can't explain: the deadline passed, the app or the host was unavailable. */
const NOT_A_REFUSAL: ReadonlySet<string> = new Set(['deadline', 'app_unavailable', 'host_busy', 'conflict']);

/**
 * An attempt that ended without a verdict on a refused model call: inconclusive with reason `infra_error` and the
 * refusal, never `path_broken` or `error`. A verdict stands (its check was answered), and so do reasons that are no
 * model call's (the deadline, the app's reset).
 */
export function refusedVerifyAttempt(at: VerifyAttempt, refusal: InfraError | null): VerifyAttempt {
  if (!refusal || at.outcome !== 'inconclusive' || NOT_A_REFUSAL.has(at.reason_code ?? '')) return at;
  return { ...at, reason_code: 'infra_error', reason: infraErrorLine(refusal).slice(0, 500), infra_error: refusal };
}

/** Why an attempt ended before the trigger, or could not decide. */
class Stop extends Error {
  constructor(
    readonly code: Code,
    why: string,
  ) {
    super(why);
  }
}

/** A not_reproduced attempt this close to the lead may be probed once more (the engine decides). */
export const NEAR_SLOW_SHARE = 0.75;

/**
 * Close, not the same: the trigger reached and something happened, only not quite what the lead saw (a local change
 * where it saw the screen replaced, or the other way round; a response just under the slow threshold).
 */
export function nearMiss(conditions: Plan['conditions'], results: VerifyConditionResult[]): boolean {
  const failed = results.flatMap((r, i) => {
    const c = conditions[i];
    return r.met === false && c ? [{ r, c }] : [];
  });
  return (
    failed.length > 0 &&
    failed.every(({ r, c }) => {
      if (c.kind === 'before_after')
        return (r.measured === 'local' || r.measured === 'exit') && (c.outcome === 'local' || c.outcome === 'exit');
      if (isKnownCondition(c) && c.kind === 'response_time' && c.expect === 'slow_response' && typeof r.measured === 'number')
        return r.measured >= NEAR_SLOW_SHARE * c.slow_response_ms;
      return false;
    })
  );
}

/** The plan's first condition of a known kind. */
function condition<K extends KnownVerifyCondition['kind']>(
  conditions: VerifyCondition[],
  kind: K,
): Extract<KnownVerifyCondition, { kind: K }> | undefined {
  return conditions.find((c): c is Extract<KnownVerifyCondition, { kind: K }> => isKnownCondition(c) && c.kind === kind);
}

/** An attempt's outcome before the shared fields are added. */
type Verdict = Pick<VerifyAttempt, 'outcome' | 'reason_code' | 'reason'> & {
  conditions?: VerifyConditionResult[];
  near_miss?: boolean;
};

export class VerifyRunner {
  private readonly plan: Plan;
  private readonly strategy: Plan['strategies'][number];
  private freshBrowsers = 0;
  private attemptIndex = 0;
  /** Frames the current attempt's vision checks looked at, beyond before and after. */
  private frames: ImageRef[] = [];
  private act: StepAct | null = null;

  constructor(private readonly d: VerifyDeps) {
    this.plan = d.assignment.verify.plan;
    const strategy = this.plan.strategies[d.assignment.verify.strategy];
    if (!strategy) throw new Error(`the plan has no strategy ${d.assignment.verify.strategy}`);
    this.strategy = strategy;
  }

  private log(m: string): void {
    this.d.log?.(`verify ${this.plan.id}: ${m}`);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private load(): number {
    return (this.d.hostLoad ?? hostLoad)();
  }

  private get graceMs(): number {
    return this.d.assignment.timeouts.grace_ms ?? 0;
  }

  private get actMs(): number {
    return this.d.assignment.timeouts.act_ms;
  }

  private progress(phase: ReproPhase, step: number | null = null, steps = 0, expected: string | null = null): void {
    this.d.link.sendProgress?.({
      job_id: this.d.assignment.job.id,
      finding_id: this.plan.finding_id,
      attempt: this.attemptIndex,
      attempts: this.strategy.attempts,
      phase,
      step,
      steps,
      expected_screen: expected,
    });
  }

  private usage(u: { input: number; output: number }, ms: number): UsageRecord {
    const a = this.d.assignment;
    return usageRecord(jobUsageScope(a, this.d.agentId), {
      source: 'vision',
      purpose: 'symptom_check',
      model: a.vision.insight.model,
      input: u.input,
      output: u.output,
      images: 1,
      ms,
      visionEndpointId: a.vision.insight.id,
    });
  }

  /** The conditions' vision questions: images uploaded and kept as the attempt's frames, usage sent. */
  private readonly ask: AskVision = async (question, after, before) => {
    const r: SymptomCheckResult = before
      ? await checkChangeOn(this.d.vision, after, before, question)
      : await checkSymptomOn(this.d.vision, after.png, after.ref, question, null, null, {
          decisionOnFull: this.d.assignment.vision.cost.symptom_decision_on_full,
        });
    this.d.link.putBlob(r.check.image.sha256, r.png, r.check.image.mime);
    this.frames.push(r.check.image);
    this.d.link.sendDurable('usage', { records: r.calls.map((c) => this.usage(c.usage, c.ms)) });
    return { answer: r.check.answer, explanation: r.check.explanation };
  };

  private hands(): Promise<Driver> {
    return replayHands(
      { ...this.d, graceMs: this.graceMs, settleMs: this.d.settleMs ?? 0, now: () => this.now() },
      { attempt: this.freshBrowsers++, planId: this.plan.id },
    );
  }

  /** A path step that would type a credential runs only on the sign-in form (setup steps run on the fresh app). */
  private async credentialGate(h: Driver, s: ReproStep): Promise<string | null> {
    if (s.role === 'preamble') return null;
    if (!carriesCredential(s.instruction, s.setup?.instruction, ...(s.actions ?? []).map((x) => x.text))) return null;
    const a = await checkLoginScreen(this.d.vision, await h.port.screenshot());
    this.d.link.sendDurable('usage', { records: [this.usage(a.usage, a.ms)] });
    return a.ok ? null : credentialRefusal(a.explanation);
  }

  /** One step's input: a setup action, a scroll, or its actions (located by description) or instruction (AI step). */
  private async input(h: Driver, s: ReproStep, gate: boolean): Promise<{ error: string } | { t0: number; target: ClickTarget | null }> {
    this.act = null;
    const refused = gate ? await this.credentialGate(h, s) : null;
    if (refused) return { error: refused };
    if (s.setup) {
      const err = await h.setup(s.setup, { actMs: this.actMs });
      return err ? { error: err } : { t0: this.now(), target: null };
    }
    const scroll = parseScrollInstruction(s.instruction);
    if (scroll) {
      await h.port.scroll(scroll.direction, scroll.amount);
      return { t0: this.now(), target: null };
    }
    const r = await performStep(h, s, { ai: false, actMs: this.actMs, graceMs: this.graceMs, now: () => this.now() });
    this.act = r.act;
    return r.ok ? { t0: r.t0, target: r.target } : { error: r.error };
  }

  /** The action fact of the step just run; a fact never breaks the replay. */
  private async fact(h: Driver, before: Shot, after: Shot | null, measured: { responseMs: number | null } | null): Promise<Shot | null> {
    const act = this.act;
    this.act = null;
    if (!act) return null;
    try {
      const r = await sendReplayFact(h, act, before, after, measured, {
        now: () => this.now(),
        graceMs: this.graceMs,
        settleMs: this.d.settleMs ?? 0,
      });
      this.lastFact = r.fact;
      return r.settled;
    } catch (e) {
      this.log(`action fact not sent: ${errorMessage(e)}`);
      return null;
    }
  }
  private lastFact: Awaited<ReturnType<typeof sendReplayFact>>['fact'] = null;

  /** Steps before the trigger (setup, then the strategy's path). Throws Stop with where it broke. */
  private async drive(h: Driver, steps: { s: ReproStep; setup: boolean }[]): Promise<void> {
    for (const [i, { s, setup }] of steps.entries()) {
      if (this.d.isStopped?.()) throw new Stop('job_lost', 'stopped');
      this.progress(setup ? 'setup' : 'replay', i, steps.length, s.expected_screen_name ?? null);
      const before = await h.peek().catch(() => null);
      let r: Awaited<ReturnType<VerifyRunner['input']>>;
      try {
        r = await this.input(h, s, !setup);
      } catch (e) {
        r = { error: errorMessage(e) };
      }
      if ('error' in r) {
        if (this.act?.failed && before) await this.fact(h, before, null, null);
        throw new Stop('path_broken', `${setup ? 'setup' : 'path'} broke at step ${i + 1} (${s.instruction.slice(0, 120)}): ${r.error}`);
      }
      const after = await h.waitForScreen(before?.png ?? null, s.expected_phash ?? null);
      if (before) await this.fact(h, before, after, null);
    }
  }

  /**
   * The before-state: the trigger's frame (within the grace period); `proven` when it looks like discovery's before
   * frame. A frame that looks different still runs the trigger: a whole-frame hash tells another page of a list, a
   * filtered list or other rows apart from discovery's, which are the same screen. The engine judges the start screen
   * by its screen identity and never counts an attempt that started elsewhere.
   */
  private async beforeState(h: Driver): Promise<{ frame: Shot; proven: boolean }> {
    const want = this.plan.trigger.from_screen?.phash ?? null;
    const frame = want ? await h.waitForScreen(null, want) : await h.peek();
    return { frame, proven: !!want && sameScreen(frame.png, want) };
  }

  /** The trigger: its steps, the last one measured; then a second click when the plan asks for one. */
  private async trigger(h: Driver, start: Shot, proven: boolean): Promise<Omit<TriggerEvidence, 'pair'> & { loadBefore: number }> {
    const steps = this.plan.trigger.steps;
    const rt = condition(this.plan.conditions, 'response_time');
    let before = start;
    for (const [i, s] of steps.slice(0, -1).entries()) {
      const r = await this.input(h, s, true);
      if ('error' in r) throw new Stop('path_broken', `trigger broke at step ${i + 1}: ${r.error}`);
      const after = await h.waitForScreen(before.png, null);
      before = (await this.fact(h, before, after, null)) ?? after;
    }
    const last = steps.at(-1);
    if (!last) throw new Stop('path_broken', 'the trigger has no steps');
    const loadBefore = this.load();
    const r = await this.input(h, last, true);
    if ('error' in r) {
      if (this.act?.failed) await this.fact(h, before, null, null);
      throw new Stop('path_broken', `trigger broke at step ${steps.length}: ${r.error}`);
    }
    const graceMs = rt?.grace_ms ?? this.graceMs;
    const checkMs = rt?.check_ms ?? GRACE_CHECK_MS;
    const w = await h.watch({ before: before.png, zero: r.t0, windowStart: r.t0, graceMs, checkMs, lookFirst: true, raw: true });
    const settled = (await this.fact(h, before, null, { responseMs: w.responseMs })) ?? (await h.peek());
    const ev: Omit<TriggerEvidence, 'pair'> & { loadBefore: number } = {
      before,
      after: settled,
      responseMs: w.responseMs,
      proven: proven && !!r.target,
      loadBefore,
    };
    if (rt?.expect === 'first_click' && w.responseMs === null) {
      if (!ev.proven || !r.target) ev.secondClick = { kind: 'skipped', why: 'the trigger screen or its element is not proven' };
      else {
        const again = await h.clickAgain(r.target, { before: before.png, zero: r.t0, graceMs, checkMs });
        ev.secondClick =
          again.kind === 'changed'
            ? { kind: 'late', responseMs: again.responseMs }
            : again.kind === 'clicked'
              ? { kind: 'clicked', responseMs: again.responseMs }
              : { kind: 'not_found' };
        if (again.kind === 'clicked') ev.after = await h.waitForScreen(before.png, null);
      }
    }
    return ev;
  }

  /** The first action pair's second action, right after the trigger. */
  private async pair(h: Driver, after: Shot): Promise<TriggerEvidence['pair']> {
    const c = condition(this.plan.conditions, 'action_pair');
    if (!c) return undefined;
    let before = after;
    for (const [i, s] of c.second.entries()) {
      const r = await this.input(h, s, true).catch((e: unknown) => ({ error: errorMessage(e) }));
      if ('error' in r) return { error: `step ${i + 1}: ${r.error}` };
      const next = await h.waitForScreen(before.png, s.expected_phash ?? null);
      before = (await this.fact(h, before, next, null)) ?? next;
    }
    h.store(before);
    return { after: before };
  }

  private stepCount(): number {
    const pair = condition(this.plan.conditions, 'action_pair');
    return this.plan.setup.length + this.strategy.path.length + this.plan.trigger.steps.length + (pair?.second.length ?? 0);
  }

  /** The attempt's outcome from what the agent measured on its conditions. */
  private verdict(h: Driver, conditions: VerifyConditionResult[], load: number): Verdict {
    const met = conditions.map((c) => c.met);
    if (met.includes(false)) {
      const typed = h.takeTypedMismatches();
      if (typed.length)
        return { outcome: 'inconclusive', reason_code: 'path_broken', reason: `a typed value did not stick: ${typed[0]}`, conditions };
      return {
        outcome: 'not_reproduced',
        reason_code: null,
        reason: null,
        conditions,
        near_miss: nearMiss(this.plan.conditions, conditions),
      };
    }
    if (met.every((m) => m === true)) {
      const limit = this.plan.limits.max_host_load;
      if (limit !== null && load > limit)
        return {
          outcome: 'inconclusive',
          reason_code: 'host_busy',
          reason: `host busy (load ${load.toFixed(2)} per CPU, limit ${limit})`,
          conditions,
        };
      return { outcome: 'reproduced', reason_code: null, reason: null, conditions };
    }
    const open = conditions.filter((c) => c.met === null).map((c) => `${c.kind}: ${c.detail ?? 'not decided'}`);
    return { outcome: 'inconclusive', reason_code: 'error', reason: `not decided on the agent: ${open.join('; ')}`, conditions };
  }

  async attempt(index: number): Promise<VerifyAttempt> {
    this.attemptIndex = index;
    this.frames = [];
    this.lastFact = null;
    const a = this.d.assignment;
    const started = nowIso();
    let reached = false;
    let before: ImageRef | null = null;
    let after: ImageRef | null = null;
    let load: number | null = null;
    const out = (p: Verdict): VerifyAttempt => ({
      plan_id: this.plan.id,
      finding_id: this.plan.finding_id,
      job_id: a.job.id,
      strategy: a.verify.strategy,
      strategy_kind: this.strategy.kind,
      index,
      started_at: started,
      ended_at: nowIso(),
      reached_trigger: reached,
      outcome: p.outcome,
      ...(p.near_miss ? { near_miss: true } : {}),
      reason_code: p.reason_code,
      reason: p.reason ? p.reason.slice(0, 500) : null,
      observed: {
        conditions: p.conditions ?? [],
        fact_id: this.lastFact?.id ?? null,
        element: this.plan.trigger.element ?? null,
        timings: reached ? (this.lastFact?.timestamps ?? null) : null,
      },
      evidence: { before, after, frames: this.frames },
      host_load: load,
    });
    const stop = (code: Code, why: string) => out({ outcome: 'inconclusive', reason_code: code, reason: why });
    // Wall-clock time: the deadline is a moment, not a measurement.
    if (Date.now() >= Date.parse(this.plan.limits.deadline_at)) return stop('deadline', "the plan's deadline passed before this attempt");
    const max = this.plan.limits.max_steps ?? null;
    if (max !== null && this.stepCount() > max)
      return stop('path_broken', `the attempt needs ${this.stepCount()} steps, more than the plan's limit of ${max}`);
    this.progress('reset');
    const reset = a.app && (a.app.reset.url || a.app.reset.command) ? a.app.reset : this.plan.target.reset;
    const fresh = await freshApp({ reset, ownApp: this.d.ownApp ?? false, ...(this.d.resetApp ? { resetApp: this.d.resetApp } : {}) });
    if (!fresh.ok) return stop('app_unavailable', fresh.why);
    let h: Driver | null = null;
    try {
      h = await this.hands();
      await this.drive(h, [...this.plan.setup.map((s) => ({ s, setup: true })), ...this.strategy.path.map((s) => ({ s, setup: false }))]);
      const start = await this.beforeState(h);
      const ev = await this.trigger(h, start.frame, start.proven);
      reached = true;
      this.progress('check');
      h.store(ev.before);
      h.store(ev.after);
      before = ev.before.ref;
      after = ev.after.ref;
      load = Math.max(ev.loadBefore, this.load());
      const pair = await this.pair(h, ev.after);
      if (pair && 'after' in pair) this.frames.push(pair.after.ref);
      const firstPair = this.plan.conditions.findIndex((c) => c.kind === 'action_pair');
      const conditions = await checkConditions(
        this.plan.conditions,
        (c, i) => ({
          ...ev,
          ...(c.kind !== 'action_pair'
            ? {}
            : i === firstPair
              ? { pair }
              : { pair: { error: 'only the first action pair of a plan runs in one attempt' } }),
        }),
        this.ask,
      );
      return out(this.verdict(h, conditions, load));
    } catch (e) {
      if (e instanceof Stop) return stop(e.code, e.message);
      return stop('error', errorMessage(e));
    } finally {
      if (h) await h.close(undefined, (m) => this.log(m));
    }
  }

  async run(): Promise<VerifyJobResult> {
    const a = this.d.assignment;
    const { link } = this.d;
    link.sendDurable('job.accepted', { job_id: a.job.id });
    link.sendDurable('job.status', { job_id: a.job.id, status: 'running', detail: null });
    const attempts: VerifyAttempt[] = [];
    for (let i = 0; i < this.strategy.attempts; i++) {
      if (this.d.isStopped?.() || this.d.ending?.()) break;
      const at = refusedVerifyAttempt(await this.attempt(i), this.d.refusal?.() ?? null);
      attempts.push(at);
      link.sendDurable('verify.attempt', { attempt: at });
      this.log(`attempt ${i + 1}/${this.strategy.attempts}: ${at.outcome}${at.reason ? ` (${at.reason_code}: ${at.reason})` : ''}`);
      // Past the deadline no attempt starts: one says so, the rest are not run.
      if (at.reason_code === 'deadline') break;
    }
    const n = attempts.filter((x) => x.outcome === 'reproduced').length;
    const down = this.d.ending?.() ?? null;
    // Every attempt refused: the job could not do its work, whatever ended it.
    const allRefused = attempts.length > 0 && attempts.every((x) => x.reason_code === 'infra_error');
    const infra = (down ? this.d.blockedBy?.() : null) ?? (allRefused ? (attempts.at(-1)?.infra_error ?? null) : null);
    const detail =
      down ?? (infra ? `every attempt ended on a refusal: ${infraErrorLine(infra)}` : `${n}/${attempts.length} attempts reproduced`);
    const status = infra ? 'blocked' : down ? 'failed' : this.d.isStopped?.() ? 'cancelled' : 'completed';
    link.sendDurable('job.status', { job_id: a.job.id, status, detail, ...(infra ? { infra_error: infra } : {}) });
    return { status, attempts, detail, ...(infra ? { infra } : {}) };
  }
}
