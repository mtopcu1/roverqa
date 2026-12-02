// The hands both callers use (hands/index.ts has the interface): everything the explorer (host/act.ts) and the
// replayer (repro/runner.ts) must do the same way on top of the browser port. Moved here from those two callers
// without changing what they do; the fixes that make discovery and replay measure alike come after the move.
import {
  type ActionFact,
  errorMessage,
  GRACE_CHECK_MS,
  type ReplayAction,
  type ResponseTiming,
  type SetupAction,
  type SubStep,
} from '@roverqa/shared';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import { imageRefFor } from '../image/png.js';
import type { CredentialHands } from '../masking/index.js';
import { hostLoad } from '../util/load.js';
import { Baseline } from './baseline.js';
import { actionFact, type FactInput, type FactSink } from './fact.js';
import { type ActOptions, type ActOutcome, type BrowserPort, closeWithin, type VisionCallStats } from './port.js';
import { inputMoment, SETTLE_QUIET_MS, waitForQuiet, watchForChange } from './probe.js';
import { type Observed, type ObservedInput, ReactionWatch } from './reaction.js';
import type { ReplayDriver } from './recorded.js';
import { sameScreen } from './screen.js';
import { type BrowserAction, mayBeInvisible } from './timed.js';
import type {
  Action,
  ActResult,
  Frame,
  Hands,
  Located,
  PlannedAction,
  PlannedResult,
  Settled,
  SettleSpec,
  Shot,
  Watched,
  WatchSpec,
} from './types.js';

/** Pointer actions: replayed at the located position of `locate_prompt`, never at the recorded one. */
export const POINTER = new Set(['Tap', 'DoubleClick', 'RightClick', 'Hover', 'DragAndDrop']);

/** A located pointer action: what a second click clicks again. */
export interface ClickTarget {
  action: ReplayAction;
  prompt: string;
  center: [number, number];
  rect: Located['rect'];
}

/** What a second click on the same element found. */
export type ClickAgain =
  /** The screen had changed before the second click: the first click's late response, in ms from `zero`. */
  | { kind: 'changed'; responseMs: number }
  /** Clicked again; the second click's response (null: no change within the grace period). */
  | { kind: 'clicked'; responseMs: number | null }
  /** The element wasn't found again where the first click hit it: no second click. */
  | { kind: 'not_found' };

export interface SharedHandsDeps<P extends BrowserPort = BrowserPort> {
  /** The browser behind the credential seam (masking/hands.ts). */
  port: CredentialHands<P>;
  /** The grace period: how long a locate looks again, and a wait for a screen lasts. */
  graceMs: number;
  /** The settle wait after a recorded action, on this clock (the first look comes no earlier). Default 0. */
  settleMs?: number;
  /** Clock and sleep for response times (tests pass fake ones that the sleep advances). */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Store a screenshot as a blob (ControlLink.putBlob). Without it nothing is stored. */
  putBlob?: (sha256: string, png: Buffer, mime: string) => void;
  /** Replace the default capture, look and store (the session host's own; tests pass fakes). */
  capture?: () => Promise<Frame>;
  peek?: () => Promise<Shot>;
  store?: (shot: Shot) => void;
  /** Host load (1-minute load average per CPU); default: this host's. */
  hostLoad?: () => number;
  isStopped?: () => boolean;
  /** Where the action facts go (C2 `action.fact`); without it none are built. */
  facts?: FactSink;
  /** The baseline frame's wait in ms (hands/baseline.ts); 0 or unset = none. Only with `facts`. */
  baselineMs?: number;
  /**
   * Watch the screen from each real input of a planned act (hands/reaction.ts), so its first reaction and settle are
   * measured from frames, not from the first look after the act returned. Default on; ports that report no inputs
   * (ActOptions.onInput) fall back to the first look.
   */
  watchInputs?: boolean;
  /** The settle's quiet window, also for the reaction watch (default SETTLE_QUIET_MS). */
  quietMs?: number;
  log?: (msg: string) => void;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Is `p` on the element the first click hit (its rect; without one, within 24 px of where it was)? */
function inRect(p: [number, number], r: Located['rect'], was: [number, number]): boolean {
  if (r) return p[0] >= r.left && p[0] <= r.left + r.width && p[1] >= r.top && p[1] <= r.top + r.height;
  return Math.hypot(p[0] - was[0], p[1] - was[1]) <= 24;
}

export class SharedHands<P extends BrowserPort = BrowserPort> implements Hands {
  /** The last action fact's `seq` (1-based, gapless per session). */
  private factSeq = 0;
  /** Typed values that did not stick, as the acts reported them (takeTypedMismatches). */
  private readonly typed: string[] = [];
  private readonly baseline: Baseline;
  constructor(private readonly d: SharedHandsDeps<P>) {
    this.baseline = new Baseline({
      ms: d.facts ? (d.baselineMs ?? 0) : 0,
      now: () => this.now(),
      sleep: (ms) => this.sleep(ms),
      stopped: () => this.stopped(),
    });
  }

  /**
   * The before frame of an act, from `take` (which stores its frames or not, `stored`; `first`: one it already took).
   * On a newly reached screen a second one a moment later, and the first goes to the act's fact as its baseline
   * (hands/baseline.ts).
   */
  async before<S extends Shot>(take: () => Promise<S>, stored: boolean, first?: S): Promise<S> {
    return this.baseline.before(first ?? (await take()), take, stored);
  }

  get viewport(): { width: number; height: number } {
    return this.d.port.viewport;
  }

  get port(): CredentialHands<P> {
    return this.d.port;
  }

  now(): number {
    return (this.d.now ?? Date.now)();
  }

  sleep(ms: number): Promise<void> {
    return (this.d.sleep ?? realSleep)(ms);
  }

  private get graceMs(): number {
    return this.d.graceMs;
  }

  private stopped(): boolean {
    return this.d.isStopped?.() ?? false;
  }

  /** Locate a content description, looking again within the grace period (a list that is still loading). */
  async locate(prompt: string, o: { withinMs?: number } = {}): Promise<Located | null> {
    const within = o.withinMs ?? this.graceMs;
    const t0 = this.now();
    for (;;) {
      // Small targets get deep-locate's cropped second pass, as an act's pointer actions do (discovery).
      const at = await this.d.port.locate(prompt, { deep: true });
      const elapsed = this.now() - t0;
      if (at || elapsed >= within || this.stopped()) return at;
      await this.sleep(Math.min(GRACE_CHECK_MS * 2, within - elapsed));
    }
  }

  act(a: PlannedAction, o: { timeoutMs: number }): Promise<PlannedResult>;
  act(a: Action, o: { timeoutMs: number }): Promise<ActResult>;
  async act(a: Action, o: { timeoutMs: number }): Promise<ActResult> {
    const r = await this.actOnce(a, o);
    // The mismatches belong to the act that typed them: none stays queued for a later reader.
    const typedMismatches = this.d.port.takeTypedMismatches?.() ?? [];
    this.typed.push(...typedMismatches);
    return { ...r, typedMismatches };
  }

  /**
   * Every typed value that did not stick since the last call: those the acts reported, then any an act outside the
   * hands left on the port (the brain drives the port itself). Clears them.
   */
  takeTypedMismatches(): string[] {
    return [...this.typed.splice(0), ...(this.d.port.takeTypedMismatches?.() ?? [])];
  }

  private async actOnce(a: Action, o: { timeoutMs: number }): Promise<Omit<ActResult, 'typedMismatches'>> {
    const opts: ActOptions = { timeoutMs: o.timeoutMs };
    switch (a.kind) {
      case 'instruction': {
        const startedAt = this.now();
        const w = this.reactionWatch();
        const outcome = await this.d.port.act(a.text, { ...opts, ...(a.deepLocate ? { deepLocate: true } : {}), ...w.opts });
        return this.timed(outcome, startedAt, await w.stop());
      }
      case 'flow': {
        let startedAt = this.now();
        let w = this.reactionWatch();
        let outcome = await this.d.port.replay(a.entries, { ...opts, ...w.opts });
        // A replay that broke (an entry Midscene can't run any more) falls back to planning the action once.
        // What the broken replay did reach the page with stays part of the act: its inputs come before the fallback's.
        let prior: ObservedInput[] = [];
        if (a.fallback !== null && outcome.status === 'failed') {
          prior = (await w.stop())?.each ?? [];
          startedAt = this.now();
          w = this.reactionWatch();
          outcome = await this.d.port.act(a.fallback, { ...opts, ...w.opts });
        }
        return { ...this.timed(outcome, startedAt, await w.stop()), ...(prior.length ? { prior } : {}) };
      }
      case 'browser': {
        const startedAt = this.now();
        return this.timed(await this.browserAct(a.action), startedAt);
      }
      case 'scroll': {
        const startedAt = this.now();
        await this.d.port.scroll(a.direction, a.amount);
        const returnedAt = this.now();
        return { outcome: null, error: null, startedAt, inputAt: startedAt, returnedAt, located: null };
      }
      case 'recorded':
        return this.recorded(a.action, a.locateWithinMs);
    }
  }

  /** A reaction watch for one planned act, and the act options that feed it; off: no hook, `stop` says null. */
  private reactionWatch(): { opts: Pick<ActOptions, 'onInput'>; stop: () => Promise<Observed | null> } {
    if (this.d.watchInputs === false) return { opts: {}, stop: async () => null };
    const port = this.d.port;
    const w = new ReactionWatch<Buffer>({
      now: () => this.now(),
      sleep: (ms) => this.sleep(ms),
      // Plain frames, in memory only: compared, never stored or sent.
      frame: () => port.screenshot(),
      differ: (a, b) => classifyChange(pixelDiff(a, b)) !== 'none',
      checkMs: GRACE_CHECK_MS,
      graceMs: this.graceMs,
      quietMs: this.d.quietMs ?? SETTLE_QUIET_MS,
      ...(this.d.log ? { log: this.d.log } : {}),
    });
    return { opts: { onInput: w.input }, stop: () => w.stop() };
  }

  /**
   * Response times count from the input, not from the end of the act: Midscene waits after an action before it
   * returns. Watched from the input: its moment as the port reported it; otherwise estimated from the act's dump.
   */
  private timed(outcome: ActOutcome, startedAt: number, observed: Observed | null = null): Omit<PlannedResult, 'typedMismatches'> {
    const returnedAt = this.now();
    return {
      outcome,
      error: outcome.status === 'failed' ? (outcome.error ?? 'unknown') : null,
      startedAt,
      inputAt: observed ? observed.inputAt : inputMoment(outcome, startedAt, returnedAt),
      returnedAt,
      located: null,
      observed,
    };
  }

  /** Perform a recorded action, then wait the settle time on this clock (one settle rule for every input). */
  private settled(): (a: ReplayAction) => Promise<void> {
    const port: BrowserPort & Partial<Pick<ReplayDriver, 'perform'>> = this.d.port;
    if (typeof port.perform !== 'function') throw new Error('these hands cannot replay recorded actions (no browser page)');
    const perform = port.perform.bind(port);
    const settleMs = this.d.settleMs ?? 0;
    return async (a) => {
      await perform(a);
      if (settleMs > 0) await this.sleep(settleMs);
    };
  }

  /**
   * One recorded action at the place its description is found now. Keys, waits and typing into the focused field
   * need no locate; a scroll without a description scrolls the page. An error when the target isn't there.
   */
  private async recorded(a: ReplayAction, withinMs: number): Promise<Omit<ActResult, 'typedMismatches'>> {
    const perform = this.settled();
    const startedAt = this.now();
    const result = (error: string | null, inputAt: number, located: Located | null): Omit<ActResult, 'typedMismatches'> => ({
      outcome: null,
      error,
      startedAt,
      inputAt,
      returnedAt: this.now(),
      located,
    });
    if (!a.locate_prompt) {
      const inputAt = this.now();
      await perform({ ...a, center: null, to: null });
      return result(null, inputAt, null);
    }
    const at = await this.locate(a.locate_prompt, { withinMs });
    if (!at) return result(`couldn't find ${JSON.stringify(a.locate_prompt)} on the screen`, this.now(), null);
    let to: [number, number] | null = null;
    if (a.action_type === 'DragAndDrop') {
      const drop = await this.locate(a.to_locate_prompt!, { withinMs });
      if (!drop) return result(`couldn't find ${JSON.stringify(a.to_locate_prompt)} on the screen`, this.now(), null);
      to = drop.center;
    }
    const inputAt = this.now();
    await perform({ ...a, center: at.center, to });
    return result(null, inputAt, { center: at.center, rect: at.rect ?? null });
  }

  /** Run a browser action as one recorded sub-step. */
  private async browserAct(a: BrowserAction): Promise<ActOutcome> {
    const t0 = Date.now();
    const perform = this.d.port.browserAction?.bind(this.d.port);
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

  /** A masked screenshot; `store` keeps it as a blob. `ms`: how long taking (and storing) it took, wall clock. */
  async capture(o: { store?: boolean } = {}): Promise<Frame> {
    if (o.store !== false && this.d.capture) return this.d.capture();
    if (o.store === false && this.d.peek) return { ...(await this.d.peek()), ms: 0 };
    const t0 = Date.now();
    const { png, masked } = await this.d.port.maskedShot();
    const shot = { png, ref: imageRefFor(png, { masked }) };
    if (o.store !== false) this.store(shot);
    return { ...shot, ms: Date.now() - t0 };
  }

  /** A masked screenshot kept in memory only: stored as a blob only if a report uses it (`store`). */
  async peek(): Promise<Shot> {
    if (this.d.peek) return this.d.peek();
    const { png, ref } = await this.capture({ store: false });
    return { png, ref };
  }

  store(shot: Shot): void {
    if (this.d.store) this.d.store(shot);
    else this.d.putBlob?.(shot.ref.sha256, shot.png, shot.ref.mime);
  }

  /**
   * The first look after an act: capture (stored) once `settleMs` have passed since the input moment `from`. An act
   * that already waited that long after its input (Midscene waits after an action) is looked at at once.
   */
  async look(settleMs: number, from: number): Promise<Frame> {
    const wait = from + settleMs - this.now();
    if (wait > 0) await this.sleep(wait);
    return this.capture();
  }

  /**
   * The grace poll: compare the screen with `before` every `checkMs` (local pixel diffs, no vision calls) until it
   * changes or `graceMs` from `windowStart` have passed. `raw` frames skip the credential mask (the replayer's
   * measurement, unchanged by the move).
   */
  async watch(spec: WatchSpec & { raw?: boolean }): Promise<Watched> {
    const frame = spec.raw
      ? async (): Promise<Shot> => {
          const png = await this.d.port.screenshot();
          return { png, ref: imageRefFor(png) };
        }
      : () => this.peek();
    const r = await watchForChange<Shot>({
      now: () => this.now(),
      sleep: (ms) => this.sleep(ms),
      frame,
      changed: (f) => classifyChange(pixelDiff(spec.before, f.png)) !== 'none',
      zero: spec.zero,
      windowStart: spec.windowStart,
      graceMs: spec.graceMs,
      checkMs: spec.checkMs,
      lookFirst: spec.lookFirst,
    });
    return { changed: r.changed, quiet: r.quiet, responseMs: r.responseMs };
  }

  async settle(spec: SettleSpec): Promise<Settled> {
    const quietMs = spec.quietMs ?? SETTLE_QUIET_MS;
    const ms = (t: number) => Math.max(0, Math.round(t - spec.zero));
    if (!spec.reacted) return { result: 'no_reaction', firstReactionMs: null, settledMs: ms(spec.afterAt), frame: spec.after, quietMs };
    // Watched from the input: the first reaction and the last change the watch saw, before the after frame.
    const reactedAt = Math.min(spec.reactedAt ?? spec.afterAt, spec.afterAt);
    const changedAt = Math.min(Math.max(spec.changedAt ?? spec.afterAt, reactedAt), spec.afterAt);
    const q = await waitForQuiet<Shot>({
      now: () => this.now(),
      sleep: (t) => this.sleep(t),
      frame: () => this.peek(),
      differ: (a, b) => classifyChange(pixelDiff(a.png, b.png)) !== 'none',
      last: spec.after,
      lastAt: spec.afterAt,
      changedAt,
      deadline: Math.max(spec.deadline, changedAt + quietMs),
      quietMs,
      checkMs: spec.checkMs ?? GRACE_CHECK_MS,
    });
    return {
      result: q.settled ? 'settled' : 'not_settled',
      firstReactionMs: ms(reactedAt),
      settledMs: ms(q.at),
      frame: q.frame,
      quietMs,
      ...(spec.firstLookAt != null ? { firstLookMs: ms(spec.firstLookAt) } : {}),
    };
  }

  /**
   * Wait for a screen after a step (the agent's grace rule, docs/findings.md#slow-response-and-no-reaction): look
   * every GRACE_CHECK_MS until the screen is `expected` (a recorded dHash), or, without one, until it changed from
   * `before`; at most the grace period. Returns the last frame (masked, not stored).
   */
  async waitForScreen(before: Buffer | null, expected: string | null): Promise<Shot> {
    const t0 = this.now();
    for (;;) {
      const frame = await this.peek();
      const done = expected ? sameScreen(frame.png, expected) : !before || classifyChange(pixelDiff(before, frame.png)) !== 'none';
      const elapsed = this.now() - t0;
      if (done || elapsed >= this.graceMs || this.stopped()) return frame;
      await this.sleep(Math.min(GRACE_CHECK_MS, this.graceMs - elapsed));
    }
  }

  /**
   * A second click on the element the first click hit, as discovery's retry does, and its response. Only when the
   * element is still as it was: a first click that was merely slow would be undone (a toggle) or repeated (a submit).
   */
  async clickAgain(t: ClickTarget, o: { before: Buffer; zero: number; graceMs: number; checkMs: number }): Promise<ClickAgain> {
    const now = await this.d.port.screenshot();
    const changed =
      classifyChange(pixelDiff(o.before, now)) !== 'none' || (!!t.rect && classifyChange(pixelDiff(o.before, now, t.rect)) !== 'none');
    if (changed) return { kind: 'changed', responseMs: Math.max(o.graceMs + 1, Math.round(this.now() - o.zero)) };
    const at = await this.d.port.locate(t.prompt, { deep: true });
    if (!at || !inRect(at.center, t.rect ?? null, t.center)) return { kind: 'not_found' };
    const t0 = this.now();
    await this.settled()({ ...t.action, center: at.center, to: null });
    const w = await this.watch({
      before: o.before,
      zero: t0,
      windowStart: t0,
      graceMs: o.graceMs,
      checkMs: o.checkMs,
      lookFirst: true,
      raw: true,
    });
    return { kind: 'clicked', responseMs: w.responseMs };
  }

  /** A response timing with this host's load. */
  /**
   * The action fact of one measured act (C2), sent to the sink: the settle's frame is stored as its after frame. Null
   * without a sink, or when the fact breaks the contract: it is dropped and reported, and the act goes on.
   */
  fact(f: Omit<FactInput, 'after' | 'viewport' | 'hostLoad'>): ActionFact | null {
    const sink = this.d.facts;
    if (!sink) return null;
    const ok = f.status === 'ok';
    const base = this.baseline.take(f.before.sha256);
    let fact: ActionFact;
    try {
      fact = actionFact(sink, this.factSeq + 1, {
        ...f,
        baseline: base ? { image: base.shot.ref, delay_ms: base.delayMs } : null,
        after: ok ? f.settle.frame.ref : null,
        viewport: this.viewport,
        hostLoad: this.load(),
      });
    } catch (e) {
      sink.dropped?.(errorMessage(e));
      return null;
    }
    if (ok) this.store(f.settle.frame);
    if (base?.store) this.store(base.shot);
    this.factSeq++;
    sink.send(fact);
    return fact;
  }

  timing(t: Omit<ResponseTiming, 'host_load'>): ResponseTiming {
    return { ...t, host_load: this.load() };
  }

  /** This host's load per CPU. */
  load(): number {
    return (this.d.hostLoad ?? hostLoad)();
  }

  /**
   * Acts whose effect must show: not a hover, Escape or wait (may be invisible) and not a browser action (Back,
   * resize: retrying one through Midscene would do something else). Only these are timed and retried.
   */
  isTimed(instruction: string, browser: BrowserAction | null): boolean {
    return !mayBeInvisible(instruction) && !browser;
  }

  /** A repro setup action (wait, reload, scroll, act): performed as described, never replayed from a recording. */
  async setup(a: SetupAction, o: { actMs: number }): Promise<string | null> {
    const h = this.d.port;
    switch (a.kind) {
      case 'wait': {
        // In short slices, so a stop doesn't wait out a long wait.
        // nosemgrep: eval_nodejs -- setTimeout gets a function (the resolver), never a string
        const end = Date.now() + (a.wait_ms ?? 0);
        while (Date.now() < end) {
          if (this.stopped()) return 'stopped';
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
        const out = await h.act(a.instruction, { timeoutMs: o.actMs });
        return out.status === 'failed' ? `setup step failed: ${out.error ?? 'unknown'}` : null;
      }
    }
  }

  stats(): VisionCallStats {
    return this.d.port.stats();
  }

  close(ms?: number, log?: (msg: string) => void): Promise<void> {
    return closeWithin(this.d.port, ms, log);
  }
}
