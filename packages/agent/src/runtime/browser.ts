// Playwright Chromium + Midscene (library SDK) as Rover's hands for web targets.
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Persona, Timeouts, VisionCostPolicy, VisionEndpoint } from '@roverqa/shared';
import { type Browser, type BrowserContext, chromium, type Page } from 'playwright';
import { pngSize } from '../image/png.js';
import { resolveSecretRef } from '../util/secrets.js';
import { deepLocate, needsDeepLocate } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import { type MidsceneExecutionLike, mapExecutions } from './dump.js';
import type { ActOutcome, Hands, ScrollAmount, ScrollDirection, VisionCallStats } from './hands.js';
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
  env?: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
}

/** Midscene model config for one endpoint (keys as in Midscene's env vars). */
export function midsceneModelConfig(
  insight: VisionEndpoint,
  locate: VisionEndpoint | null,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const cfg: Record<string, string> = {
    MIDSCENE_MODEL_NAME: insight.model,
    MIDSCENE_MODEL_BASE_URL: insight.base_url,
    MIDSCENE_MODEL_API_KEY: resolveSecretRef(insight.api_key_ref, env) ?? 'none',
    MIDSCENE_MODEL_FAMILY: insight.family,
    // Instruct model, thinking off explicitly (SPEC §20).
    MIDSCENE_MODEL_REASONING_ENABLED: 'false',
    MIDSCENE_MODEL_TIMEOUT: String(insight.request_timeout_ms),
  };
  if (locate) {
    cfg.MIDSCENE_LOCATE_MODEL_NAME = locate.model;
    cfg.MIDSCENE_LOCATE_MODEL_BASE_URL = locate.base_url;
    cfg.MIDSCENE_LOCATE_MODEL_API_KEY = resolveSecretRef(locate.api_key_ref, env) ?? 'none';
    cfg.MIDSCENE_LOCATE_MODEL_FAMILY = locate.family;
    cfg.MIDSCENE_LOCATE_MODEL_REASONING_ENABLED = 'false';
  }
  return cfg;
}

const POINTER_ACTIONS = new Set(['Tap', 'DoubleClick', 'RightClick', 'Hover', 'Input']);

type DeviceActionLike = { name: string; call: (param: Record<string, unknown>, ctx: unknown) => Promise<unknown> };

export class BrowserHands implements Hands {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  // biome-ignore lint/suspicious/noExplicitAny: Midscene's agent type is large and version-specific.
  private agent: any = null;
  private readonly visionStats: VisionCallStats = newVisionStats();
  readonly viewport: { width: number; height: number };

  constructor(private readonly opts: BrowserHandsOptions) {
    this.viewport = { width: opts.persona.viewport.width, height: opts.persona.viewport.height };
  }

  private log(msg: string): void {
    this.opts.log?.(msg);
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

    // Midscene writes logs and caches under MIDSCENE_RUN_DIR; keep them out of the working directory.
    process.env.MIDSCENE_RUN_DIR ??= path.join(tmpdir(), 'roverqa-midscene');
    const { PlaywrightAgent } = await import('@midscene/web/playwright/agent');
    const stats = this.visionStats;
    this.agent = new PlaywrightAgent(this.page, {
      generateReport: false,
      autoPrintReportMsg: false,
      replanningCycleLimit: this.opts.timeouts.act_replan_limit,
      waitAfterAction: this.opts.timeouts.settle_ms,
      modelConfig: midsceneModelConfig(this.opts.vision.insight, this.opts.vision.locate, this.opts.env),
      createOpenAIClient: async (openai: unknown) => guardOpenAIClient(openai as never, stats),
      // Shrink factor is the inverse of the policy scale; 1 = full resolution (decision R8).
      screenshotShrinkFactor: Math.max(1, 1 / this.opts.vision.cost.screenshot_scale),
    } as never);
    this.installPngScreenshots();
    this.installDeepLocate();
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
   * first-pass hit and re-locate inside the crop with one more single-image call. Wraps the device's action space.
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
      if (!POINTER_ACTIONS.has(a.name) || (a as { __roverWrapped?: boolean }).__roverWrapped) return a;
      const call = a.call;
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
          if (this.opts.vision.cost.crop_when_region_known && loc?.center && needsDeepLocate(loc.rect)) {
            const prompt = typeof loc.prompt === 'string' ? loc.prompt : (loc.description ?? '');
            try {
              const shot = await this.screenshot();
              const r = prompt ? await deepLocate(this.opts.visionCaller, shot, prompt, { center: loc.center, rect: loc.rect }) : null;
              if (!r) this.log(`deep-locate "${prompt}": no confident refinement, keeping the first pass`);
              if (r) {
                this.visionStats.deepLocates++;
                this.log(`deep-locate "${prompt}": ${loc.center.join(',')} -> ${r.center.join(',')}`);
                loc.center = r.center;
                loc.rect = r.rect;
              }
            } catch (e) {
              this.log(`deep-locate skipped: ${(e as Error).message}`);
            }
          }
          return call.call(iface, param, ctx);
        },
      };
      (wrapped as { __roverWrapped?: boolean }).__roverWrapped = true;
      return wrapped;
    };
    for (let i = 0; i < space.length; i++) space[i] = wrap(space[i]!);
  }

  async screenshot(): Promise<Buffer> {
    if (!this.page) throw new Error('browser not started');
    return this.page.screenshot({ type: 'png', fullPage: false });
  }

  async act(instruction: string, opts: { timeoutMs: number; credentials: { name: string; value: string }[] }): Promise<ActOutcome> {
    const executions = (): MidsceneExecutionLike[] => (this.agent?.dump?.executions ?? []) as MidsceneExecutionLike[];
    const from = executions().length;
    const t0 = Date.now();
    let status: ActOutcome['status'] = 'ok';
    let summary: string | null = null;
    let error: string | null = null;
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const r = await Promise.race([
        this.agent.aiAct(instruction, { abortSignal: ac.signal }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            ac.abort();
            reject(new Error(`act timed out after ${opts.timeoutMs} ms`));
          }, opts.timeoutMs);
        }),
      ]);
      summary = r == null ? null : String(typeof r === 'object' ? JSON.stringify(r) : r).slice(0, 500) || null;
    } catch (e) {
      status = 'failed';
      error = String((e as Error)?.message ?? e).slice(0, 500);
    } finally {
      if (timer) clearTimeout(timer);
    }
    const mapped = mapExecutions(executions(), from, opts.credentials);
    // Mask credential values in the summary/error too.
    for (const c of opts.credentials) {
      if (!c.value) continue;
      if (summary) summary = summary.split(c.value).join(`{{cred:${c.name}}}`);
      if (error) error = error.split(c.value).join(`{{cred:${c.name}}}`);
    }
    if (status === 'failed' && mapped.substeps.some((s) => s.kind === 'action' && s.status === 'finished')) status = 'partial';
    const lastPlan = [...mapped.substeps].reverse().find((s) => s.kind === 'plan' && s.output);
    if (!summary && lastPlan?.output) summary = lastPlan.output;
    return { status, summary, error, mapped, ms: Date.now() - t0 };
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
    this.browser = null;
    this.page = null;
  }
}

/** Size of a PNG, re-exported for callers that only have the hands. */
export { pngSize };
