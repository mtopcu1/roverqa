// Playwright Chromium + Midscene (library SDK) as Rover's hands for web targets.

import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { InfraError, Persona, Rect, SubStep, Timeouts, VisionCostPolicy, VisionEndpoint } from '@roverqa/shared';
import { errorMessage } from '@roverqa/shared';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { pngSize } from '../image/png.js';
import { JobSecrets } from '../util/secrets.js';
import type { VisionCaller } from '../vision/client.js';
import { field, InfraFailure } from '../vision/infra.js';
import { deepLocate, needsDeepLocate } from './deep-locate.js';
import { type MidsceneExecutionLike, mapExecutions } from './dump.js';
import type { ActOptions, ActOutcome, BrowserPort, LocateOptions, ScrollAmount, ScrollDirection, VisionCallStats } from './port.js';
import { typeIntoDateLike } from './typed-value.js';
import { guardOpenAIClient, newVisionStats } from './vision-guard.js';

export interface BrowserHandsOptions {
  appUrl: string;
  persona: Pick<Persona, 'viewport' | 'locale' | 'timezone'>;
  vision: { insight: VisionEndpoint; locate: VisionEndpoint | null; cost: VisionCostPolicy };
  timeouts: Pick<Timeouts, 'act_replan_limit' | 'settle_ms'>;
  /** Rover's own vision client, used for deep-locate. */
  visionCaller: VisionCaller;
  frozenClock?: string | null;
  headless?: boolean;
  /** The job's own secrets, for the Midscene API keys. */
  secrets?: JobSecrets;
  log?: (msg: string) => void;
}

/**
 * Output cap for Midscene's own calls (locate, act planning). Midscene sends no max_tokens, so hosted endpoints
 * (OpenRouter and the like) reserve the model's full output window per call and reject it when the account balance
 * can't cover that. Locate/plan answers are a few hundred tokens; 2048 leaves room.
 */
export const MIDSCENE_MAX_TOKENS = 2048;

/** Midscene model config for one endpoint (keys as in Midscene's env vars). */
export function midsceneModelConfig(
  insight: VisionEndpoint,
  locate: VisionEndpoint | null,
  secrets: JobSecrets = new JobSecrets(),
): Record<string, string> {
  const cfg: Record<string, string> = {
    MIDSCENE_MODEL_NAME: insight.model,
    MIDSCENE_MODEL_BASE_URL: insight.base_url,
    MIDSCENE_MODEL_API_KEY: secrets.resolve(insight.api_key_ref) ?? 'none',
    MIDSCENE_MODEL_FAMILY: insight.family,
    // Instruct model, thinking off explicitly (SPEC §20).
    MIDSCENE_MODEL_REASONING_ENABLED: 'false',
    MIDSCENE_MODEL_TIMEOUT: String(insight.request_timeout_ms),
    MIDSCENE_MODEL_EXTRA_BODY_JSON: JSON.stringify({ max_tokens: MIDSCENE_MAX_TOKENS }),
  };
  if (locate) {
    cfg.MIDSCENE_LOCATE_MODEL_NAME = locate.model;
    cfg.MIDSCENE_LOCATE_MODEL_BASE_URL = locate.base_url;
    cfg.MIDSCENE_LOCATE_MODEL_API_KEY = secrets.resolve(locate.api_key_ref) ?? 'none';
    cfg.MIDSCENE_LOCATE_MODEL_FAMILY = locate.family;
    cfg.MIDSCENE_LOCATE_MODEL_REASONING_ENABLED = 'false';
    cfg.MIDSCENE_LOCATE_MODEL_EXTRA_BODY_JSON = JSON.stringify({ max_tokens: MIDSCENE_MAX_TOKENS });
  }
  return cfg;
}

const POINTER_ACTIONS = new Set(['Tap', 'DoubleClick', 'RightClick', 'Hover', 'Input']);
/** Device actions Rover already wrapped (deep-locate, input hook): never wrapped twice. */
const WRAPPED = new WeakSet<DeviceActionLike>();
/** Device actions that send no input to the page: no reaction to watch. */
const NOT_INPUT = new Set(['Sleep', 'Finished', 'Assert']);

export type DeviceActionLike = { name: string; call: (param: Record<string, unknown>, ctx: unknown) => Promise<unknown> };

/**
 * Why a direct navigation to `url` is refused, or null when it is allowed: only http(s) pages on the app's own
 * origin. Links the app itself shows can still be followed by clicking them, like a user would.
 */
export function navigationBlockReason(url: unknown, appUrl: string): string | null {
  const app = new URL(appUrl);
  let u: URL;
  try {
    u = new URL(String(url ?? ''), app);
  } catch {
    return `not a valid URL: ${String(url).slice(0, 100)}`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `only http(s) pages of the app can be opened, not ${u.protocol} URLs`;
  if (u.origin !== app.origin)
    return `only pages of the app under test (${app.origin}) can be opened directly; click links in the app instead`;
  return null;
}

/** Replace Midscene's `Navigate` action (in place) with one that refuses URLs outside the app. */
export function guardNavigation(space: DeviceActionLike[], appUrl: string): void {
  for (let i = 0; i < space.length; i++) {
    const a = space[i]!;
    if (a.name !== 'Navigate') continue;
    const call = a.call;
    space[i] = {
      ...a,
      call: async (param, ctx) => {
        const reason = navigationBlockReason(param?.url, appUrl);
        if (reason) throw new Error(`Navigate refused: ${reason}`);
        return call({ ...param, url: new URL(String(param.url), appUrl).href }, ctx);
      },
    };
  }
}

/**
 * A new run dir for Midscene, mode 0700, under a base only the agent owns: `ROVERQA_MIDSCENE_DIR` (the agent image
 * sets /var/lib/roverqa/midscene), else ~/.roverqa/midscene. Never the shared temp dir: the app under test runs in
 * the same container and could plant symlinks there that Midscene's log writes follow.
 */
export function midsceneRunDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.ROVERQA_MIDSCENE_DIR || path.join(homedir(), '.roverqa', 'midscene');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const st = lstatSync(base);
  const uid = process.getuid?.();
  // Windows has no uid or mode bits: the user profile already keeps other users out.
  if (uid !== undefined) {
    if (!st.isDirectory() || st.uid !== uid)
      throw new Error(`Midscene run dir base ${base} is not a private directory of this user (mode 0700, not a symlink)`);
    if ((st.mode & 0o077) !== 0) chmodSync(base, 0o700);
  }
  return mkdtempSync(path.join(base, 'run-'));
}

export class BrowserHands implements BrowserPort {
  /** Midscene's run dir for this browser (midsceneRunDir); removed on close. */
  private runDir: string | null = null;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: Midscene's agent type is large and version-specific.
  private agent: any = null;
  private readonly visionStats: VisionCallStats = newVisionStats();
  /** Retry mode: deep-locate every pointer target, whatever its size. */
  private forceDeepLocate = false;
  /** Deep-locate refinements in the current run: Midscene's dump keeps the first-pass point, Rover records the real one. */
  private nudges: { from: [number, number]; to: [number, number]; rect: Rect }[] = [];
  /** The current act's input hook (ActOptions.onInput): runs right before each device action reaches the page. */
  private onInput: (() => Promise<void>) | null = null;
  /** Date / time inputs that didn't take the intended value, until the repro runner takes them. */
  private typedMismatches: string[] = [];
  /** The window size. Readers keep a reference to this object, so a resize updates it in place. */
  private readonly size: { width: number; height: number };
  /** Midscene's last model call, when the service refused it (vision-guard.ts); null after an answer. */
  private lastRefusal: InfraError | null = null;

  constructor(private readonly opts: BrowserHandsOptions) {
    this.size = { width: opts.persona.viewport.width, height: opts.persona.viewport.height };
  }

  get viewport(): Readonly<{ width: number; height: number }> {
    return this.size;
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
  }

  noteTypedMismatch(message: string): void {
    this.typedMismatches.push(message);
    this.log(`typed value: ${message}`);
  }

  takeTypedMismatches(): string[] {
    return this.typedMismatches.splice(0);
  }

  async start(): Promise<void> {
    const v = this.opts.persona.viewport;
    this.browser = await chromium.launch({
      headless: this.opts.headless ?? true,
      // Running as root needs --no-sandbox; --test-type hides the warning infobar that pollutes screenshots (S0).
      args: ['--no-sandbox', '--test-type', '--disable-dev-shm-usage'],
    });
    this.context = await this.browser.newContext({
      viewport: { width: v.width, height: v.height },
      deviceScaleFactor: v.device_scale_factor,
      locale: this.opts.persona.locale,
      timezoneId: this.opts.persona.timezone,
    });
    if (this.opts.frozenClock) await this.context.clock.setFixedTime(new Date(this.opts.frozenClock));
    this.page = await this.context.newPage();
    await this.page.goto(this.opts.appUrl, { waitUntil: 'load' });

    // Midscene writes logs (typed values included) and caches under MIDSCENE_RUN_DIR: a fresh dir only the agent can write.
    this.runDir = midsceneRunDir();
    process.env.MIDSCENE_RUN_DIR = this.runDir;
    const { PlaywrightAgent } = await import('@midscene/web/playwright/agent');
    const stats = this.visionStats;
    this.agent = new PlaywrightAgent(this.page, {
      generateReport: false,
      autoPrintReportMsg: false,
      replanningCycleLimit: this.opts.timeouts.act_replan_limit,
      waitAfterAction: this.opts.timeouts.settle_ms,
      modelConfig: midsceneModelConfig(this.opts.vision.insight, this.opts.vision.locate, this.opts.secrets),
      createOpenAIClient: async (openai: unknown) =>
        guardOpenAIClient(openai as never, stats, {
          source: { service: 'vision', endpoint: this.endpointOf(openai) },
          onCall: (refusal) => {
            this.lastRefusal = refusal;
          },
        }),
      // Shrink factor is the inverse of the policy scale; 1 = full resolution (decision R8).
      screenshotShrinkFactor: Math.max(1, 1 / this.opts.vision.cost.screenshot_scale),
    } as never);
    this.installPngScreenshots();
    this.installNavigationGuard();
    this.installDeepLocate();
  }

  /** The vision endpoint a Midscene client talks to: the locate endpoint when it has its base URL, else insight. */
  private endpointOf(client: unknown): string {
    const base = field(client, 'baseURL');
    const { insight, locate } = this.opts.vision;
    const same = (a: unknown, b: string) => typeof a === 'string' && a.replace(/\/$/, '') === b.replace(/\/$/, '');
    return locate && same(base, locate.base_url) && !same(base, insight.base_url) ? locate.id : insight.id;
  }

  /**
   * The refusal that ended a failed Midscene call, reported to the job's outage guard once (a budget or auth refusal
   * ends the job there); null when the failure was not the service's.
   */
  private refusal(): InfraError | null {
    const r = this.lastRefusal;
    this.lastRefusal = null;
    if (r) this.opts.visionCaller.recordModelCall?.(r);
    return r;
  }

  /** The input hook of the act in progress, before a device action reaches the page. A failing hook never stops the act. */
  private async beforeInput(name: string): Promise<void> {
    if (NOT_INPUT.has(name) || !this.onInput) return;
    await this.onInput().catch((e: unknown) => this.log(`input hook failed: ${errorMessage(e)}`));
  }

  /**
   * Midscene's planner has a `Navigate` action that opens any URL, file:// included. The planner reads the target
   * app's screens, so app content could steer it to local files (agent token, app secrets) or to another site.
   */
  private installNavigationGuard(): void {
    const space = this.agent?.fullActionSpace as DeviceActionLike[] | undefined;
    if (!Array.isArray(space)) {
      this.log('navigation guard not installed: Midscene action space not found');
      return;
    }
    guardNavigation(space, this.opts.appUrl);
  }

  /**
   * Midscene's web page captures JPEG; Rover stores PNG (content-addressed, perceptual hash, lossless crops).
   * Plan screenshots then match the after-shots byte for byte when nothing changed.
   */
  private installPngScreenshots(): void {
    const iface = this.agent?.interface as { screenshotBase64?: () => Promise<string> } | undefined;
    if (!iface || !this.page) return;
    const page = this.page;
    iface.screenshotBase64 = async () =>
      `data:image/png;base64,${(await page.screenshot({ type: 'png', fullPage: false })).toString('base64')}`;
  }

  /**
   * Deep-locate (SPEC §20 decisions): before a pointer action on a target smaller than ~50 px, crop around the
   * first-pass hit and re-locate inside the crop with one more single-image call. Wraps the device's action space;
   * every input action also runs the act's input hook right before it reaches the page (after any refinement).
   */
  private installDeepLocate(): void {
    // Midscene 1.18 builds `fullActionSpace` once in the Agent constructor and hands the same array to its task
    // executor, so the actions are replaced in place.
    const space = this.agent?.fullActionSpace as DeviceActionLike[] | undefined;
    const iface = this.agent?.interface;
    if (!Array.isArray(space)) {
      this.log('deep-locate not installed: Midscene action space not found');
      return;
    }
    const wrap = (a: DeviceActionLike): DeviceActionLike => {
      if (WRAPPED.has(a)) return a;
      const call = a.call;
      if (!POINTER_ACTIONS.has(a.name)) {
        // Any other input: only the input hook (the moment the input reaches the page).
        const plain: DeviceActionLike = {
          ...a,
          call: async (param, ctx) => {
            await this.beforeInput(a.name);
            return call.call(iface, param, ctx);
          },
        };
        WRAPPED.add(plain);
        return plain;
      }
      const wrapped: DeviceActionLike = {
        ...a,
        call: async (param, ctx) => {
          const loc = param?.locate as
            | {
                center?: [number, number];
                rect?: { left: number; top: number; width: number; height: number };
                description?: string;
                prompt?: unknown;
              }
            | undefined;
          if (this.opts.vision.cost.crop_when_region_known && loc?.center && (this.forceDeepLocate || needsDeepLocate(loc.rect))) {
            const prompt = typeof loc.prompt === 'string' ? loc.prompt : (loc.description ?? '');
            const r = await this.refine(prompt, loc.center, loc.rect);
            if (r) {
              this.nudges.push({ from: [loc.center[0], loc.center[1]], to: r.center, rect: r.rect });
              loc.center = r.center;
              loc.rect = r.rect;
            }
          }
          // After the locate (and its refinement): the input reaches the page now.
          await this.beforeInput(a.name);
          // A date / time input: set the value the text means and read it back, instead of typing into its segments.
          if (a.name === 'Input' && this.page && typeof param?.value === 'string' && param.value) {
            // No located target: the focused element.
            const typed = await typeIntoDateLike(this.page, loc?.center ?? null, param.value);
            if (typed.kind === 'mismatch') {
              this.noteTypedMismatch(typed.message);
              throw new Error(`Input: ${typed.message}`);
            }
            if (typed.kind === 'ok') return undefined;
          }
          return call.call(iface, param, ctx);
        },
      };
      WRAPPED.add(wrapped);
      return wrapped;
    };
    for (let i = 0; i < space.length; i++) space[i] = wrap(space[i]!);
  }

  async screenshot(): Promise<Buffer> {
    if (!this.page) throw new Error('browser not started');
    return this.page.screenshot({ type: 'png', fullPage: false });
  }

  /** Run one Midscene call with a timeout and map everything it recorded into sub-steps. */
  private async run(label: string, fn: (signal: AbortSignal) => Promise<unknown>, opts: ActOptions): Promise<ActOutcome> {
    const executions = (): MidsceneExecutionLike[] => (this.agent?.dump?.executions ?? []) as MidsceneExecutionLike[];
    const from = executions().length;
    const t0 = Date.now();
    let status: ActOutcome['status'] = 'ok';
    let summary: string | null = null;
    let error: string | null = null;
    let infra: InfraError | null = null;
    this.lastRefusal = null;
    const calls = this.visionStats.calls;
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    this.forceDeepLocate = !!opts.deepLocate;
    this.onInput = opts.onInput ?? null;
    this.nudges = [];
    try {
      const r = await Promise.race([
        fn(ac.signal),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            ac.abort();
            reject(new Error(`${label} timed out after ${opts.timeoutMs} ms`));
          }, opts.timeoutMs);
        }),
      ]);
      summary = r == null ? null : String(typeof r === 'object' ? JSON.stringify(r) : r).slice(0, 500) || null;
      // The service answered: a run of failed calls is over.
      if (this.visionStats.calls > calls) this.opts.visionCaller.recordModelCall?.(null);
    } catch (e) {
      status = 'failed';
      error = errorMessage(e).slice(0, 500);
      infra = this.refusal();
    } finally {
      if (timer) clearTimeout(timer);
      this.forceDeepLocate = false;
      this.onInput = null;
    }
    const mapped = mapExecutions(executions(), from);
    applyNudges(mapped.substeps, this.nudges);
    if (status === 'failed' && mapped.substeps.some((s) => s.kind === 'action' && s.status === 'finished')) status = 'partial';
    const lastPlan = [...mapped.substeps].reverse().find((s) => s.kind === 'plan' && s.output);
    if (!summary && lastPlan?.output) summary = lastPlan.output;
    // Raw: the credential hands around these (masking/hands.ts) turn values back into references.
    return { status, summary, error, mapped, ms: Date.now() - t0, ...(infra ? { infra } : {}) };
  }

  act(instruction: string, opts: ActOptions): Promise<ActOutcome> {
    return this.run(
      'act',
      (signal) => this.agent.aiAct(instruction, { abortSignal: signal, ...(opts.deepLocate ? { deepLocate: true } : {}) }),
      opts,
    );
  }

  replay(entries: Record<string, unknown>[], opts: ActOptions): Promise<ActOutcome> {
    return this.run(
      'replay',
      async () => {
        for (const e of entries) await replayEntry(this.agent, e);
        return null;
      },
      opts,
    );
  }

  /** Deep-locate's second pass around a first-pass hit; null keeps the first pass. Never throws. */
  private async refine(
    prompt: string,
    center: [number, number],
    rect: Rect | undefined,
  ): Promise<{ center: [number, number]; rect: Rect } | null> {
    if (!prompt) return null;
    try {
      const r = await deepLocate(this.opts.visionCaller, await this.screenshot(), prompt, { center, rect: rect ?? null });
      if (!r) {
        this.log(`deep-locate "${prompt}": no confident refinement, keeping the first pass`);
        return null;
      }
      this.visionStats.deepLocates++;
      this.log(`deep-locate "${prompt}": ${center.join(',')} -> ${r.center.join(',')}`);
      return { center: r.center, rect: r.rect };
    } catch (e) {
      this.log(`deep-locate skipped: ${errorMessage(e)}`);
      return null;
    }
  }

  async locate(prompt: string, opts: LocateOptions = {}): Promise<{ center: [number, number]; rect: Rect } | null> {
    let at: { center: [number, number]; rect: Rect };
    this.lastRefusal = null;
    try {
      const r = (await this.agent.aiLocate(prompt)) as { center?: [number, number]; rect?: Rect } | undefined;
      if (!r?.center || !r.rect) return null;
      at = { center: [Math.round(r.center[0]), Math.round(r.center[1])], rect: r.rect };
    } catch (e) {
      // A refused model call is not "not found": the caller must not read it as a missing element or a broken path.
      const refused = this.refusal();
      if (refused) throw new InfraFailure(refused, { cause: e });
      return null;
    }
    // A small target gets the cropped second pass, as an act's pointer action does (installDeepLocate).
    if (opts.deep && this.opts.vision.cost.crop_when_region_known && needsDeepLocate(at.rect))
      return (await this.refine(prompt, at.center, at.rect)) ?? at;
    return at;
  }

  async hoverAt(point: [number, number]): Promise<void> {
    if (!this.page) throw new Error('browser not started');
    await this.page.mouse.move(point[0], point[1]);
    await this.page.waitForTimeout(Math.max(150, this.opts.timeouts.settle_ms));
  }

  async parkPointer(): Promise<void> {
    if (!this.page) return;
    // Bottom-right corner: rarely interactive, and the viewport edge never shows a tooltip.
    await this.page.mouse.move(this.viewport.width - 1, this.viewport.height - 1);
  }

  /** Narrow window for the "resize" action kind: a common phone size. */
  static readonly NARROW = { width: 390, height: 844 };

  async browserAction(action: 'back' | 'reload' | 'resize_narrow' | 'resize_restore'): Promise<{ ok: boolean; detail: string }> {
    if (!this.page) throw new Error('browser not started');
    const settle = () => this.page!.waitForTimeout(Math.max(300, this.opts.timeouts.settle_ms));
    if (action === 'back') {
      const r = await this.page.goBack({ waitUntil: 'load', timeout: 15_000 }).catch((e: Error) => e);
      await settle();
      if (r instanceof Error) return { ok: false, detail: `browser Back failed: ${r.message.slice(0, 200)}` };
      return r === null && this.page.url() === this.opts.appUrl
        ? { ok: true, detail: 'browser Back (no earlier page in history, or a single-page app route)' }
        : { ok: true, detail: 'browser Back' };
    }
    if (action === 'reload') {
      const r = await this.page.reload({ waitUntil: 'load', timeout: 30_000 }).catch((e: Error) => e);
      await settle();
      return r instanceof Error
        ? { ok: false, detail: `reload failed: ${r.message.slice(0, 200)}` }
        : { ok: true, detail: 'page reloaded' };
    }
    const v = this.opts.persona.viewport;
    const size = action === 'resize_narrow' ? BrowserHands.NARROW : { width: v.width, height: v.height };
    await this.page.setViewportSize(size);
    this.size.width = size.width;
    this.size.height = size.height;
    await settle();
    return { ok: true, detail: `window resized to ${size.width}×${size.height}` };
  }

  async scroll(direction: ScrollDirection, amount: ScrollAmount): Promise<void> {
    if (!this.page) throw new Error('browser not started');
    const { width, height } = this.viewport;
    await this.page.mouse.move(Math.round(width / 2), Math.round(height / 2));
    const span = direction === 'up' || direction === 'down' ? height : width;
    const dist = amount === 'to_end' ? 100_000 : Math.round(span * (amount === 'half' ? 0.45 : 0.85));
    const sign = direction === 'up' || direction === 'left' ? -1 : 1;
    if (direction === 'up' || direction === 'down') await this.page.mouse.wheel(0, sign * dist);
    else await this.page.mouse.wheel(sign * dist, 0);
    await this.page.waitForTimeout(this.opts.timeouts.settle_ms);
  }

  stats(): VisionCallStats {
    return { ...this.visionStats };
  }

  async close(): Promise<void> {
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    if (this.runDir) rmSync(this.runDir, { recursive: true, force: true });
    this.browser = null;
    this.page = null;
  }
}

/** Record where a pointer action really landed after a deep-locate refinement (in order, first match each). */
export function applyNudges(substeps: SubStep[], nudges: { from: [number, number]; to: [number, number]; rect: Rect }[]): void {
  const left = [...nudges];
  for (const s of substeps) {
    if (s.kind !== 'action' || !s.center) continue;
    const i = left.findIndex((n) => n.from[0] === s.center![0] && n.from[1] === s.center![1]);
    if (i < 0) continue;
    const n = left.splice(i, 1)[0]!;
    s.center = n.to;
    s.rect = n.rect;
  }
}

/**
 * One recorded Midscene flow entry (`{aiTap: 'Settings'}`, `{aiInput: '', value, locate}`, `{aiKeyboardPress: '',
 * keyName}`) replayed as a direct action: one locate call, no planning. Credential values are already substituted
 * (masking/hands.ts).
 */
export async function replayEntry(
  // biome-ignore lint/suspicious/noExplicitAny: Midscene's agent type is large and version-specific.
  agent: any,
  e: Record<string, unknown>,
): Promise<void> {
  const target = (key: string): string | undefined => {
    const v = (typeof e[key] === 'string' && e[key]) || e.locate;
    return typeof v === 'string' && v ? v : undefined;
  };
  if ('aiTap' in e) return agent.aiTap(target('aiTap'));
  if ('aiDoubleClick' in e) return agent.aiDoubleClick(target('aiDoubleClick'));
  if ('aiRightClick' in e) return agent.aiRightClick(target('aiRightClick'));
  if ('aiHover' in e) return agent.aiHover(target('aiHover'));
  if ('aiInput' in e) return agent.aiInput(target('aiInput'), { value: String(e.value ?? '') });
  if ('aiKeyboardPress' in e) return agent.aiKeyboardPress(target('aiKeyboardPress'), { keyName: String(e.keyName ?? 'Enter') });
  if ('aiScroll' in e) {
    const { aiScroll: _s, locate: _l, ...param } = e;
    return agent.aiScroll(target('aiScroll'), param);
  }
  if ('sleep' in e) return new Promise((r) => setTimeout(r, Math.min(5000, Number(e.sleep) || 0)));
  throw new Error(`cannot replay flow entry ${Object.keys(e).join(',')}`);
}

/** Size of a PNG, re-exported for callers that only have the hands. */
export { pngSize };
