// Repro job (SPEC §9.2): replay the suspect's recorded steps on a fresh app N times and ask the symptom question
// at the end of each attempt. Deterministic replay first (no model calls); when the replay breaks (the screen after a
// step no longer matches the recording), the attempt is redone with AI-located steps from the break on; if that
// breaks too, an optional brain-guided attempt reproduces from the reported steps.
import { execFile } from 'node:child_process';
import type { JobAssignment, ReproAttempt, ReproStep, SetupAction, UsageRecord } from '@roverqa/shared';
import type { z } from 'zod';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import type { ControlLink } from '../host/link.js';
import { hammingDistance, imageRefFor, perceptualHash } from '../image/png.js';
import type { Hands } from '../runtime/hands.js';
import { newId, nowIso } from '../util/ids.js';
import type { VisionCaller } from '../vision/client.js';
import { checkSymptomOn } from './gate.js';
import { asReplayDriver, parseScrollInstruction, type ReplayDriver, substituteCredentials } from './replay.js';

type Attempt = z.infer<typeof ReproAttempt>;
type Plan = NonNullable<JobAssignment['repro']>;

/** A screen further than this (64-bit dHash Hamming) from the recording after a step means the replay broke. */
export const REPLAY_BREAK_DISTANCE = 12;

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
  /** Clock and sleep for response measurements (tests pass fake ones). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type ResponseCheck = NonNullable<Plan['response_check']>;

/**
 * Did one replay reproduce a timing finding? `slow_response`: the first change came at or after the threshold (or
 * never, within the grace period); `no_reaction`: nothing changed within the grace period. `first_click` (and no
 * check) are decided by the symptom question instead: null.
 */
export function responseReproduces(check: ResponseCheck, responseMs: number | null): boolean | null {
  if (check.kind === 'slow_response') return responseMs === null || responseMs >= check.slow_response_ms;
  if (check.kind === 'no_reaction') return responseMs === null;
  return null;
}

export interface ReproJobResult {
  status: 'completed' | 'failed' | 'cancelled';
  attempts: Attempt[];
  detail: string;
}

export async function defaultResetApp(reset: Plan['reset']): Promise<void> {
  if (reset.url) {
    let res = await fetch(reset.url, { method: 'POST' });
    if (res.status === 405) res = await fetch(reset.url);
    if (!res.ok) throw new Error(`app reset ${reset.url} answered ${res.status}`);
  } else if (reset.command) {
    await new Promise<void>((resolve, reject) =>
      execFile('/bin/sh', ['-c', reset.command!], { timeout: 120_000 }, (e) => (e ? reject(e) : resolve())),
    );
  }
}

/** `diverged`: the first step whose screen didn't match the recording (soft: transient toasts, focus rings). */
type StepRun = { ok: true; diverged: { at: number; why: string } | null } | { ok: false; at: number; why: string };

export class ReproRunner {
  /** Steps from this index on are AI-located (the recording broke there in an earlier attempt). */
  private aiFrom: number | null = null;
  /** Screenshot right before the trigger step of the current attempt (before/after symptom check). */
  private beforeTrigger: Buffer | null = null;
  /** Set once replay and AI steps both broke: later attempts go straight to the brain (no point re-trying). */
  private brainFrom: number | null = null;
  /** The trigger's measured response in the current attempt (plans with a response_check). */
  private measured: Attempt['response'] = null;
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
    // Timing findings are decided by measuring the trigger, which a brain-guided attempt can't do.
    const timing = this.plan.response_check?.kind === 'slow_response' || this.plan.response_check?.kind === 'no_reaction';
    return this.plan.purpose === 'shorten' || timing ? null : (this.d.brain ?? null);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /**
   * Measure the trigger's response like the agent's grace period: compare the screen with the one before the trigger
   * every `check_ms`, from `t0` (the trigger's click) until it changes or `grace_ms` have passed.
   */
  private async measure(h: ReplayDriver, before: Buffer, t0: number, c: ResponseCheck): Promise<number | null> {
    const sleep = this.d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    for (;;) {
      const frame = await h.screenshot();
      const elapsed = Math.max(0, Math.round(this.now() - t0));
      if (classifyChange(pixelDiff(before, frame)) !== 'none') return elapsed;
      if (elapsed >= c.grace_ms) return null;
      await sleep(Math.min(c.check_ms, c.grace_ms - elapsed));
    }
  }

  /** A layer-3 setup action (wait, reload, scroll, act): performed as described, never replayed from a recording. */
  private async runSetup(h: ReplayDriver, a: SetupAction): Promise<string | null> {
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
        const out = await h.act(substituteCredentials(a.instruction, this.creds), {
          timeoutMs: this.d.assignment.timeouts.act_ms,
          credentials: this.creds,
        });
        return out.status === 'failed' ? `setup step failed: ${out.error ?? 'unknown'}` : null;
      }
    }
  }

  private async runStep(h: ReplayDriver, s: ReproStep, ai: boolean): Promise<string | null> {
    if (s.setup) return this.runSetup(h, s.setup);
    const scroll = parseScrollInstruction(s.instruction);
    if (scroll) {
      await h.scroll(scroll.direction, scroll.amount);
      return null;
    }
    // The trigger of a timing finding or a second-click suspect: measure its response instead of a fixed settle.
    const check = s.trigger && this.beforeTrigger ? (this.plan.response_check ?? null) : null;
    const actions = s.actions ?? [];
    if (!ai && actions.length > 0) {
      let t0 = this.now();
      for (const a of actions) {
        t0 = this.now();
        await h.perform(a, this.creds);
      }
      if (check)
        this.measured = {
          response_ms: await this.measure(h, this.beforeTrigger!, t0, check),
          grace_ms: check.grace_ms,
          check_ms: check.check_ms,
        };
      else if (this.d.settleMs) await new Promise((r) => setTimeout(r, this.d.settleMs));
      return null;
    }
    const out = await h.act(substituteCredentials(s.instruction, this.creds), {
      timeoutMs: this.d.assignment.timeouts.act_ms,
      credentials: this.creds,
    });
    if (out.status === 'failed') return `AI step failed: ${out.error ?? 'unknown'}`;
    if (check)
      this.measured = {
        response_ms: await this.measure(h, this.beforeTrigger!, this.now(), check),
        grace_ms: check.grace_ms,
        check_ms: check.check_ms,
      };
    return null;
  }

  /**
   * Drive the path. A step that can't run is a hard break. A screen that differs from the recording is only noted
   * (the first one): the attempt goes on, and the divergence matters only if the symptom then isn't there.
   */
  private async drive(h: ReplayDriver, aiFrom: number | null): Promise<StepRun> {
    const path = this.plan.path;
    this.beforeTrigger = null;
    this.measured = null;
    let diverged: { at: number; why: string } | null = null;
    for (let i = 0; i < path.length; i++) {
      if (this.d.isStopped?.()) return { ok: false, at: i, why: 'stopped' };
      const s = path[i]!;
      // Screen right before the trigger, for the before/after symptom comparison.
      if (s.trigger) this.beforeTrigger = await h.screenshot().catch(() => null);
      let err: string | null;
      try {
        err = await this.runStep(h, s, aiFrom !== null && i >= aiFrom);
      } catch (e) {
        err = (e as Error).message;
      }
      if (err) return { ok: false, at: i, why: err };
      if (!diverged && !s.trigger && s.expected_phash) {
        const dist = hammingDistance(perceptualHash(await h.screenshot()), s.expected_phash);
        if (dist > REPLAY_BREAK_DISTANCE)
          diverged = { at: i, why: `screen after step ${i + 1} differs from the recording (distance ${dist})` };
      }
    }
    return { ok: true, diverged };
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
   * The verdict of a driven path: a timing finding by its measurement (no vision call), anything else by the symptom
   * question on the final screen.
   */
  private async verdict(h: Hands): Promise<Pick<Attempt, 'outcome' | 'vision_check' | 'response'>> {
    const c = this.plan.response_check ?? null;
    const m = this.measured;
    this.measured = null;
    const byTime = c && m ? responseReproduces(c, m.response_ms) : null;
    if (c && byTime !== null) {
      this.beforeTrigger = null;
      return { outcome: byTime ? 'reproduced' : 'not_reproduced', vision_check: null, response: m };
    }
    const vc = await this.check(h);
    return { outcome: vc?.answer === 'yes' ? 'reproduced' : 'not_reproduced', vision_check: vc, ...(m ? { response: m } : {}) };
  }

  /** Symptom question on the final screen (full screenshot; legacy: crop first when the region is known). */
  private async check(h: Hands): Promise<Attempt['vision_check']> {
    const png = await h.screenshot();
    const shot = imageRefFor(png);
    this.d.link.putBlob(shot.sha256, png, shot.mime);
    const bpng = this.beforeTrigger;
    this.beforeTrigger = null;
    const before = bpng ? { png: bpng, ref: imageRefFor(bpng) } : null;
    const decisionOnFull = this.d.assignment.vision.cost.symptom_decision_on_full;
    const r = await checkSymptomOn(this.d.vision, png, shot, this.plan.symptom_check, this.plan.crop_hint?.rect ?? null, before, {
      decisionOnFull,
    });
    if (r.check.image.sha256 !== shot.sha256) this.d.link.putBlob(r.check.image.sha256, r.png, r.check.image.mime);
    const b = r.check.before_image;
    if (b && r.beforePng) this.d.link.putBlob(b.sha256, r.beforePng, b.mime);
    this.d.link.sendDurable('usage', { records: r.calls.map((c) => this.usage('symptom_check', c.usage, c.ms)) });
    return r.check;
  }

  private async fresh(): Promise<ReplayDriver> {
    await (this.d.resetApp ?? defaultResetApp)(this.plan.reset);
    return asReplayDriver(await this.d.makeHands(), this.d.settleMs ?? 0);
  }

  /** One attempt: replay → (broken) AI steps from the break → (broken) brain. */
  async attempt(index: number): Promise<Attempt> {
    const started = nowIso();
    const base = { id: newId('reproAttempt'), job_id: this.d.assignment.job.id, index, started_at: started };
    const done = (p: Pick<Attempt, 'mode' | 'note' | 'outcome' | 'failed_at_step' | 'vision_check' | 'response'>): Attempt => ({
      ...base,
      ...p,
      ended_at: nowIso(),
    });
    let mode: 'replay' | 'ai_steps' = this.aiFrom === null ? 'replay' : 'ai_steps';
    let lastBreak: { at: number; why: string } | null = null;
    const viaBrain = async (h: ReplayDriver, at: number): Promise<Attempt> => {
      const b = await this.brain!.run(h, this.plan);
      if (!b.ok) return done({ mode: 'brain', note: b.note, outcome: 'path_failed', failed_at_step: at, vision_check: null });
      const vc = await this.check(h);
      return done({
        mode: 'brain',
        note: `replay and AI steps broke at step ${at + 1}; brain-guided`,
        outcome: vc?.answer === 'yes' ? 'reproduced' : 'not_reproduced',
        failed_at_step: null,
        vision_check: vc,
      });
    };
    for (;;) {
      let h: ReplayDriver | null = null;
      try {
        h = await this.fresh();
        if (this.brainFrom !== null && this.brain) return await viaBrain(h, this.brainFrom);
        const r = await this.drive(h, mode === 'ai_steps' ? this.aiFrom : null);
        if (r.ok) {
          const v = await this.verdict(h);
          if (v.outcome !== 'reproduced' && r.diverged && (mode === 'replay' || (this.brain && this.brainFrom === null))) {
            // Not seen, and the path went off the recording: treat it as a break and fall back.
            lastBreak = r.diverged;
            this.log(`${mode} diverged at step ${r.diverged.at + 1} and the symptom wasn't seen: ${r.diverged.why}`);
            if (mode === 'replay') {
              this.aiFrom = r.diverged.at;
              mode = 'ai_steps';
              continue;
            }
            this.brainFrom = r.diverged.at;
            await h.close().catch(() => {});
            h = await this.fresh();
            return await viaBrain(h, r.diverged.at);
          }
          const note = lastBreak
            ? `replay broke at step ${lastBreak.at + 1} (${lastBreak.why}); AI-located from there`
            : r.diverged
              ? `${r.diverged.why}; went on`
              : null;
          return done({ mode, note, failed_at_step: null, ...v });
        }
        if (r.why === 'stopped') return done({ mode, note: 'stopped', outcome: 'error', failed_at_step: r.at, vision_check: null });
        lastBreak = r;
        this.log(`${mode} broke at step ${r.at + 1}: ${r.why}`);
        if (mode === 'replay') {
          // Redo from a fresh app with AI-located steps from the break on (the step before it may have misled us).
          this.aiFrom = Math.max(0, r.at);
          mode = 'ai_steps';
          continue;
        }
        if (this.brain) {
          this.brainFrom = r.at;
          await h.close().catch(() => {});
          h = await this.fresh();
          return await viaBrain(h, r.at);
        }
        return done({ mode, note: r.why, outcome: 'path_failed', failed_at_step: r.at, vision_check: null });
      } catch (e) {
        return done({ mode, note: (e as Error).message.slice(0, 500), outcome: 'error', failed_at_step: null, vision_check: null });
      } finally {
        await h?.close().catch(() => {});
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
    const detail = `${n}/${attempts.length} attempts reproduced`;
    const status = this.d.isStopped?.() ? 'cancelled' : 'completed';
    link.sendDurable('job.status', { job_id: a.job.id, status, detail });
    return { status, attempts, detail };
  }
}
