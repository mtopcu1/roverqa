// The session host: executes the brain's tools against the screen and records everything automatically
// (SPEC §6.3): screenshots, Midscene sub-steps, observations, screen identification, steps and usage.
// Runs inside `roverqa-agent run`, so the browser and the step log outlive each `claude --resume` part.
import {
  type ActVerification,
  type ImageRef,
  MCP_TOOLS,
  type McpToolInput,
  type McpToolName,
  type McpToolOutput,
  type Rect,
  type ScreenDescription,
  type ScreenObservation,
  Step,
  type SubStep,
  type Timeouts,
  type UsageRecord,
  type VisionCostPolicy,
} from '@roverqa/shared';
import { hammingDistance, imageRefFor, perceptualHash } from '../image/png.js';
import { CredentialFieldMasker } from '../masking/index.js';
import { runSuspectGate } from '../repro/gate.js';
import { describeActions } from '../runtime/dump.js';
import type { Hands } from '../runtime/hands.js';
import { newId, nowIso } from '../util/ids.js';
import { pickGreyZone } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import { canonicalText, describeScreen, identityKey } from '../vision/describe.js';
import type { ControlLink } from './link.js';

type Location = McpToolOutput<'look'>['location'];
type ScreenView = McpToolOutput<'look'>;
type AtCapture = Step['screen_at_capture'];

/** Plan screenshots further than this (Hamming, 64-bit dHash) from the last identified one count as navigation. */
export const NAVIGATION_PHASH_DISTANCE = 10;

export class StopRequested extends Error {
  constructor() {
    super('The job is stopping. Do not call any more tools; end your turn.');
  }
}

export interface SessionContext {
  projectId: string;
  runId: string | null;
  jobId: string;
  sessionId: string;
  agentId: string | null;
  personaId: string | null;
  buildId: string | null;
  visionEndpointId: string | null;
  visionModel: string;
  credentials: { name: string; value: string; mask_in_screenshots?: boolean | undefined }[];
  vocabulary: string[];
  mode: 'mission' | 'discovery' | 'repro';
  cost: VisionCostPolicy;
  timeouts: Pick<Timeouts, 'act_ms' | 'settle_ms'>;
}

interface LastObservation {
  id: string;
  phash: string;
  description: ScreenDescription;
  location: Location;
  atCapture: AtCapture;
}

interface ObserveResult {
  observation: ScreenObservation;
  location: Location;
  atCapture: AtCapture;
  unchanged: boolean;
  describeMs: number | null;
  identifyMs: number | null;
}

interface StepDraft {
  id: string;
  seq: number;
  startedAt: Date;
  brainMs: number | null;
  usage: UsageRecord[];
  visionTokens: { input: number; output: number; calls: number };
  observationIds: string[];
}

export class SessionHost {
  private stepSeq = 0;
  private lastObs: LastObservation | null = null;
  private lastToolEnd: number | null = null;
  private brainThought: string | null = null;
  private lastStepId: string | null = null;
  private lastScreenshot: { png: Buffer; ref: ImageRef } | null = null;
  private stopRequested = false;
  /** Set when the brain called done(). */
  doneResult: McpToolInput<'done'> | null = null;
  /** Tool calls handled (for the continuation loop's idle detection and the heartbeat). */
  toolCalls = 0;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    readonly ctx: SessionContext,
    private readonly hands: Hands,
    private readonly vision: VisionCaller,
    private readonly link: ControlLink,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private maskerInst: CredentialFieldMasker | null = null;
  /** Blurs credential fields in every screenshot before it is stored or described (spec §10). */
  private get masker(): CredentialFieldMasker {
    this.maskerInst ??= new CredentialFieldMasker(this.ctx.credentials);
    return this.maskerInst;
  }

  get lastStepSeq(): number {
    return this.stepSeq;
  }

  /** Claude's visible text before its next tool call (shown in the live feed). */
  setBrainThought(text: string | null): void {
    this.brainThought = text ? text.slice(0, 4000) : null;
  }

  requestStop(): void {
    this.stopRequested = true;
  }

  /** Resolves once the tool call in flight (if any) has finished. */
  async idle(): Promise<void> {
    await this.busy;
  }

  get stopping(): boolean {
    return this.stopRequested;
  }

  /** Run one tool. Calls are serialised: the screen is one shared resource. */
  call<N extends McpToolName>(name: N, rawArgs: unknown): Promise<McpToolOutput<N>> {
    const run = async (): Promise<McpToolOutput<N>> => {
      if (this.stopRequested && name !== 'done') throw new StopRequested();
      const args = MCP_TOOLS[name].input.parse(rawArgs ?? {}) as McpToolInput<N>;
      this.toolCalls++;
      try {
        const out = await this.dispatch(name, args);
        return MCP_TOOLS[name].output.parse(out) as McpToolOutput<N>;
      } finally {
        this.lastToolEnd = Date.now();
      }
    };
    const p = this.busy.then(run, run);
    this.busy = p.catch(() => undefined);
    return p;
  }

  private async dispatch(name: McpToolName, args: unknown): Promise<unknown> {
    switch (name) {
      case 'look':
        return this.look();
      case 'act':
        return this.act((args as McpToolInput<'act'>).instruction);
      case 'scroll': {
        const a = args as McpToolInput<'scroll'>;
        return this.scroll(a.direction, a.amount);
      }
      case 'route_to':
        return this.routeTo((args as McpToolInput<'route_to'>).screen_id);
      case 'recall':
        return this.recall((args as McpToolInput<'recall'>).area);
      case 'find_screen': {
        const a = args as McpToolInput<'find_screen'>;
        return this.offlineSafe(() => this.link.rpc('memory.find_screen', a), { matches: [] });
      }
      case 'report_suspect':
        return this.reportSuspect(args as McpToolInput<'report_suspect'>);
      case 'claim':
        return this.offlineSafe(
          () => this.link.rpc('claim.acquire', { job_id: this.ctx.jobId, area: (args as McpToolInput<'claim'>).area }),
          {
            claim_id: null,
            granted: false,
            held_by_other: false,
            expires_at: null,
          },
        );
      case 'release_claim':
        return this.offlineSafe(() => this.link.rpc('claim.release', args as McpToolInput<'release_claim'>), { released: false });
      case 'done':
        // Mission mode only: discovery ends on its timespan or a stop, never because the brain feels done.
        if (this.ctx.mode !== 'mission') return { acknowledged: false };
        this.doneResult = args as McpToolInput<'done'>;
        return { acknowledged: true };
    }
  }

  private async offlineSafe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch {
      return fallback;
    }
  }

  // ------------------------------------------------ steps ------------------------------------------------------

  private beginStep(): StepDraft {
    const now = Date.now();
    return {
      id: newId('step'),
      seq: ++this.stepSeq,
      startedAt: new Date(now),
      brainMs: this.lastToolEnd === null ? null : Math.max(0, now - this.lastToolEnd),
      usage: [],
      visionTokens: { input: 0, output: 0, calls: 0 },
      observationIds: [],
    };
  }

  private usage(draft: StepDraft, purpose: UsageRecord['purpose'], tokens: { input: number; output: number }, ms: number, calls = 1): void {
    draft.visionTokens.input += tokens.input;
    draft.visionTokens.output += tokens.output;
    draft.visionTokens.calls += calls;
    draft.usage.push({
      id: newId('usage'),
      project_id: this.ctx.projectId,
      at: nowIso(),
      source: 'vision',
      purpose,
      model: this.ctx.visionModel,
      agent_id: this.ctx.agentId,
      job_id: this.ctx.jobId,
      session_id: this.ctx.sessionId,
      persona_id: this.ctx.personaId,
      step_id: draft.id,
      vision_endpoint_id: this.ctx.visionEndpointId,
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      image_count: calls,
      duration_ms: Math.max(0, Math.round(ms)),
      cost_usd: null,
    });
  }

  private async capture(): Promise<{ png: Buffer; ref: ImageRef; ms: number }> {
    const t0 = Date.now();
    const { png, masked } = this.masker.shot(await this.hands.screenshot());
    const ref = imageRefFor(png, { masked });
    this.link.putBlob(ref.sha256, png, ref.mime);
    return { png, ref, ms: Date.now() - t0 };
  }

  /**
   * Describe + identify one screenshot, applying the vision cost rules: a near-identical screenshot reuses the
   * previous description and location without any vision call (rule 1).
   */
  private async observe(
    draft: StepDraft,
    shot: { png: Buffer; ref: ImageRef },
    source: ScreenObservation['source'],
    substepIndex: number | null,
    scroll: ScreenObservation['scroll'] = { vertical: null, horizontal: null },
    predictedScreenId: string | null = null,
  ): Promise<ObserveResult> {
    const phash = perceptualHash(shot.png);
    const obsId = newId('observation');
    const base = {
      id: obsId,
      project_id: this.ctx.projectId,
      session_id: this.ctx.sessionId,
      step_id: draft.id,
      source,
      substep_index: substepIndex,
      captured_at: nowIso(),
      image: shot.ref,
      phash,
      embedding: null,
      scroll,
      build_id: this.ctx.buildId,
    };
    const prev = this.lastObs;
    if (this.ctx.cost.skip_identical && prev && hammingDistance(prev.phash, phash) <= this.ctx.cost.identical_phash_distance) {
      const observation: ScreenObservation = {
        ...base,
        description_from: prev.id,
        description: prev.description,
        identity_key: identityKey(prev.description),
        canonical_text: canonicalText(prev.description),
      };
      this.link.sendDurable('observation', { observation });
      draft.observationIds.push(obsId);
      const atCapture: AtCapture = { ...prev.atCapture, is_new: false, method: 'identical_skip' };
      const location = { ...prev.location, status: prev.location.status === 'new' ? ('known' as const) : prev.location.status };
      this.lastObs = { ...prev, id: obsId, phash };
      return { observation, location, atCapture, unchanged: true, describeMs: null, identifyMs: null };
    }

    const d = await describeScreen(this.vision, shot.png, {
      temperature: this.ctx.cost.describe_temperature,
      vocabulary: this.ctx.vocabulary,
    });
    this.usage(draft, 'describe', d.usage, d.ms);
    const observation: ScreenObservation = {
      ...base,
      description_from: null,
      description: d.description,
      identity_key: identityKey(d.description),
      canonical_text: canonicalText(d.description),
    };
    // Observations are sent before the step (and before identify) so control can always resolve references.
    this.link.sendDurable('observation', { observation });
    draft.observationIds.push(obsId);

    const t0 = Date.now();
    const { location, atCapture } = await this.identify(draft, observation, shot.png, predictedScreenId);
    const identifyMs = Date.now() - t0;
    this.lastObs = { id: obsId, phash, description: d.description, location, atCapture };
    return { observation, location, atCapture, unchanged: false, describeMs: d.ms, identifyMs };
  }

  private localName(d: ScreenDescription): string {
    return `${d.app_area} › ${d.screen_kind}${d.overlay ? ` + ${d.overlay}` : ''}`;
  }

  private async identify(
    draft: StepDraft,
    observation: ScreenObservation,
    png: Buffer,
    predictedScreenId: string | null,
  ): Promise<{ location: Location; atCapture: AtCapture }> {
    let r: Awaited<ReturnType<ControlLink['rpc']>> & { outcome?: string };
    try {
      r = await this.link.rpc('screen.identify', { observation, predicted_screen_id: predictedScreenId });
    } catch {
      // Offline: identification is deferred, control matches on upload (decision P6).
      return {
        location: { screen_id: null, name: this.localName(observation.description), status: 'unknown', visits: 0, expected_screen: null },
        atCapture: { screen_id: null, name: null, is_new: false, method: 'offline', similarity: null },
      };
    }
    const res = r as Awaited<ReturnType<typeof this.link.rpc<'screen.identify'>>>;
    const expected = res.unexpected && predictedScreenId ? { screen_id: predictedScreenId, name: this.nameOf(predictedScreenId) } : null;
    if (res.outcome === 'grey_zone' && res.candidates.length > 0) {
      const pick = await pickGreyZone(this.vision, png, res.candidates);
      this.usage(draft, 'grey_zone', pick.usage, pick.ms);
      try {
        const resolved = await this.link.rpc('screen.resolve_grey_zone', { observation_id: observation.id, choice_screen_id: pick.choice });
        this.remember(resolved.screen_id, resolved.name);
        return {
          location: {
            screen_id: resolved.screen_id,
            name: resolved.name,
            status: resolved.is_new ? 'new' : 'uncertain',
            visits: 0,
            expected_screen: expected,
          },
          atCapture: {
            screen_id: resolved.screen_id,
            name: resolved.name,
            is_new: resolved.is_new,
            method: 'grey_zone',
            similarity: res.similarity,
          },
        };
      } catch {
        // fall through to the unresolved grey zone
      }
    }
    if (!res.screen) {
      return {
        location: {
          screen_id: null,
          name: this.localName(observation.description),
          status: 'uncertain',
          visits: 0,
          expected_screen: expected,
        },
        atCapture: { screen_id: null, name: null, is_new: false, method: 'grey_zone', similarity: res.similarity },
      };
    }
    this.remember(res.screen.screen_id, res.screen.name);
    const isNew = res.outcome === 'new';
    const method: AtCapture['method'] = isNew
      ? 'new'
      : predictedScreenId && predictedScreenId === res.screen.screen_id
        ? 'route_prediction'
        : res.similarity === null || res.similarity >= 0.9999
          ? 'exact_key'
          : 'embedding';
    return {
      location: {
        screen_id: res.screen.screen_id,
        name: res.screen.name,
        status: isNew ? 'new' : 'known',
        visits: res.screen.visits,
        expected_screen: expected,
      },
      atCapture: { screen_id: res.screen.screen_id, name: res.screen.name, is_new: isNew, method, similarity: res.similarity },
    };
  }

  private readonly names = new Map<string, string>();
  private remember(id: string, name: string): void {
    this.names.set(id, name);
  }
  private nameOf(id: string): string {
    return this.names.get(id) ?? id;
  }

  private finishStep(
    draft: StepDraft,
    tool: Step['tool'],
    instruction: string | null,
    timings: { actMs: number | null; screenshotMs: number; describeMs: number | null; identifyMs: number | null },
    substeps: SubStep[],
    before: ImageRef | null,
    after: ImageRef,
    atCapture: AtCapture,
    result: Step['result'],
  ): Step {
    const ended = new Date();
    const step = Step.parse({
      id: draft.id,
      project_id: this.ctx.projectId,
      run_id: this.ctx.runId,
      job_id: this.ctx.jobId,
      session_id: this.ctx.sessionId,
      seq: draft.seq,
      tool,
      instruction,
      brain_thought: this.brainThought,
      started_at: draft.startedAt.toISOString(),
      ended_at: ended.toISOString(),
      timings: {
        brain_ms: draft.brainMs,
        wait_before_ms: 0,
        act_ms: timings.actMs,
        screenshot_ms: Math.max(0, timings.screenshotMs),
        describe_ms: timings.describeMs,
        identify_ms: timings.identifyMs,
        total_ms: Math.max(0, ended.getTime() - draft.startedAt.getTime()),
      },
      substeps,
      screenshot_before: before,
      screenshot_after: after,
      observation_ids: draft.observationIds,
      screen_at_capture: atCapture,
      result,
      vision_tokens: { ...draft.visionTokens, cache_read: 0, cache_write: 0 },
    });
    this.link.sendDurable('step', { step });
    if (draft.usage.length) this.link.sendDurable('usage', { records: draft.usage });
    this.brainThought = null;
    this.lastStepId = step.id;
    return step;
  }

  private view(o: ObserveResult, seq: number): ScreenView {
    return { location: o.location, description: o.observation.description, unchanged: o.unchanged, step_seq: seq };
  }

  // ------------------------------------------------ tools ------------------------------------------------------

  async look(source: ScreenObservation['source'] = 'look'): Promise<ScreenView> {
    const draft = this.beginStep();
    const shot = await this.capture();
    this.lastScreenshot = shot;
    const o = await this.observe(draft, shot, source, null);
    this.finishStep(
      draft,
      'look',
      null,
      { actMs: null, screenshotMs: shot.ms, describeMs: o.describeMs, identifyMs: o.identifyMs },
      [],
      null,
      shot.ref,
      o.atCapture,
      {
        status: 'ok',
        summary: null,
        error: null,
      },
    );
    return this.view(o, draft.seq);
  }

  /** Substitute {{cred:name}} with values at typing time (SPEC §10). Unknown names stay as they are. */
  private substituteCredentials(text: string): string {
    return text.replace(
      /\{\{cred:([a-z0-9][a-z0-9_.-]{0,63})\}\}/g,
      (m, name: string) => this.ctx.credentials.find((c) => c.name === name)?.value ?? m,
    );
  }

  async act(instruction: string, tool: Step['tool'] = 'act', predictedScreenId: string | null = null): Promise<McpToolOutput<'act'>> {
    const draft = this.beginStep();
    const before = await this.capture();
    const beforeHash = perceptualHash(before.png);
    const outcome = await this.hands.act(this.substituteCredentials(instruction), {
      timeoutMs: this.ctx.timeouts.act_ms,
      credentials: this.ctx.credentials,
    });
    const { substeps, planShots, tokens } = outcome.mapped;
    this.masker.beginAct(substeps, before.png);
    if (tokens.calls) this.usage(draft, 'plan', tokens, outcome.ms, tokens.calls);

    // Screens passed through inside a multi-step act (SPEC §20): identify each plan screenshot where navigation
    // happened, compared with the last identified screenshot.
    const passedThrough: Location[] = [];
    let refHash = beforeHash;
    const planIdx = [...planShots.keys()].sort((a, b) => a - b);
    for (const idx of planIdx) {
      const { png, masked } = this.masker.planShot(idx, planShots.get(idx)!);
      const ref = imageRefFor(png, { masked });
      this.link.putBlob(ref.sha256, png, ref.mime);
      const sub = substeps[idx]!;
      sub.screenshot = ref;
      const h = perceptualHash(png);
      if (hammingDistance(h, refHash) > NAVIGATION_PHASH_DISTANCE) {
        const o = await this.observe(draft, { png, ref }, 'plan_screenshot', idx);
        sub.observation_id = o.observation.id;
        if (!o.unchanged) passedThrough.push(o.location);
        refHash = h;
      }
    }

    this.masker.endAct();
    if (this.ctx.timeouts.settle_ms > 0) await this.sleep(this.ctx.timeouts.settle_ms);
    const after = await this.capture();
    this.lastScreenshot = after;
    const o = await this.observe(draft, after, tool === 'route_to' ? 'route_check' : 'after_act', null, undefined, predictedScreenId);
    // The final screen is reported separately; don't list it as passed through too.
    const passed = passedThrough.filter(
      (l, i) => i < passedThrough.length - 1 || l.screen_id !== o.location.screen_id || l.name !== o.location.name,
    );
    this.finishStep(
      draft,
      tool,
      instruction,
      { actMs: outcome.ms, screenshotMs: before.ms + after.ms, describeMs: o.describeMs, identifyMs: o.identifyMs },
      substeps,
      before.ref,
      after.ref,
      o.atCapture,
      { status: outcome.status, summary: outcome.summary, error: outcome.error },
    );
    // The after-shot usually equals this act's last plan screenshot, so observe() reused that description. For the
    // brain, "unchanged" means unchanged since the step began, and a screen first seen inside this act is still new.
    const screen = this.view(o, draft.seq);
    if (o.unchanged && hammingDistance(beforeHash, perceptualHash(after.png)) > this.ctx.cost.identical_phash_distance) {
      screen.unchanged = false;
      const lastPassed = passedThrough[passedThrough.length - 1];
      if (lastPassed?.status === 'new' && lastPassed.screen_id === o.location.screen_id)
        screen.location = { ...screen.location, status: 'new' };
    }
    return {
      status: outcome.status,
      summary: outcome.summary,
      error: outcome.error,
      actions: describeActions(substeps),
      passed_through: passed,
      screen,
    };
  }

  async scroll(direction: McpToolInput<'scroll'>['direction'], amount: McpToolInput<'scroll'>['amount']): Promise<ScreenView> {
    const draft = this.beginStep();
    const t0 = Date.now();
    await this.hands.scroll(direction, amount);
    const actMs = Date.now() - t0;
    const shot = await this.capture();
    this.lastScreenshot = shot;
    const vertical = direction === 'up' && amount === 'to_end' ? 0 : null;
    const horizontal = direction === 'left' && amount === 'to_end' ? 0 : null;
    const o = await this.observe(draft, shot, 'after_act', null, { vertical, horizontal });
    // At the end of the scrollable extent when the description says nothing more is below / right.
    const d = o.observation.description;
    if (direction === 'down' && !d.more_content.below) o.observation.scroll.vertical = 1;
    if (direction === 'right' && !d.more_content.right) o.observation.scroll.horizontal = 1;
    const substep: SubStep = {
      index: 0,
      kind: 'action',
      status: 'finished',
      started_at: new Date(t0).toISOString(),
      duration_ms: actMs,
      thought: null,
      output: null,
      yaml_flow: [
        {
          aiScroll: '',
          direction,
          scrollType:
            amount === 'to_end'
              ? `scrollTo${direction === 'down' ? 'Bottom' : direction === 'up' ? 'Top' : direction === 'left' ? 'Left' : 'Right'}`
              : 'singleAction',
        },
      ],
      screenshot: null,
      observation_id: null,
      locate_prompt: null,
      center: null,
      rect: null,
      action_type: 'Scroll',
      typed_text: null,
      key_name: null,
      scroll: { direction, distance_px: null },
      tokens: null,
      error: null,
    };
    this.finishStep(
      draft,
      'scroll',
      `scroll ${direction} ${amount}`,
      { actMs, screenshotMs: shot.ms, describeMs: o.describeMs, identifyMs: o.identifyMs },
      [substep],
      null,
      shot.ref,
      o.atCapture,
      {
        status: 'ok',
        summary: null,
        error: null,
      },
    );
    return this.view(o, draft.seq);
  }

  async routeTo(screenId: string): Promise<McpToolOutput<'route_to'>> {
    let route: Awaited<ReturnType<typeof this.link.rpc<'memory.route'>>>;
    try {
      route = await this.link.rpc('memory.route', { from_screen_id: this.lastObs?.location.screen_id ?? null, to_screen_id: screenId });
    } catch {
      return { outcome: 'no_path', steps_total: 0, failed_at_step: null, screen: await this.look() };
    }
    if (route.path.length === 0) return { outcome: 'no_path', steps_total: 0, failed_at_step: null, screen: await this.look() };
    let last: McpToolOutput<'act'> | null = null;
    for (let i = 0; i < route.path.length; i++) {
      if (this.stopRequested) throw new StopRequested();
      const hop = route.path[i]!;
      last = await this.act(hop.action, 'route_to', hop.to_screen_id);
      if (last.status === 'failed' || last.screen.location.screen_id !== hop.to_screen_id) {
        return { outcome: 'failed', steps_total: route.path.length, failed_at_step: i, screen: last.screen };
      }
    }
    return { outcome: 'arrived', steps_total: route.path.length, failed_at_step: null, screen: last!.screen };
  }

  async recall(area: string | undefined): Promise<McpToolOutput<'recall'>> {
    return this.offlineSafe(() => this.link.rpc('memory.recall', { job_id: this.ctx.jobId, ...(area ? { area } : {}) }), {
      screens: [],
      flows_tested: [],
      open_findings: [],
      claimed_areas: [],
      vocabulary: this.ctx.vocabulary,
      suggestions: ['Control is unreachable right now; memory is unavailable. Keep exploring and try again later.'],
    });
  }

  /**
   * The last act and its verification for the suspect gate (`lastActVerification` is set by act()); `targetRect`
   * (the acted-on element) is used to crop the symptom check.
   */
  private lastActForGate(): Parameters<typeof runSuspectGate>[0]['lastAct'] {
    const v = (this as { lastActVerification?: { stepId: string; verification: ActVerification; targetRect?: Rect | null } | null })
      .lastActVerification;
    return v ? { stepId: v.stepId, verification: v.verification, targetRect: v.targetRect ?? null } : null;
  }

  async reportSuspect(a: McpToolInput<'report_suspect'>): Promise<McpToolOutput<'report_suspect'>> {
    if (!this.lastStepId || !this.lastScreenshot) await this.look();
    const shot = this.lastScreenshot!;
    const findingId = newId('finding');
    const mask = (s: string) => this.ctx.credentials.reduce((acc, c) => (c.value ? acc.split(c.value).join(`{{cred:${c.name}}}`) : acc), s);
    // Suspect gate (SPEC §22): symptom vision check on the relevant crop + the last act's verification.
    const g = await runSuspectGate({
      vision: this.vision,
      png: shot.png,
      shot: shot.ref,
      question: mask(a.symptom_check),
      lastAct: this.lastActForGate(),
    });
    if (g.symptom.check.image.sha256 !== shot.ref.sha256)
      this.link.putBlob(g.symptom.check.image.sha256, g.symptom.png, g.symptom.check.image.mime);
    this.link.sendDurable('finding.suspect', {
      suspect: {
        finding_id: findingId,
        project_id: this.ctx.projectId,
        job_id: this.ctx.jobId,
        session_id: this.ctx.sessionId,
        step_id: this.lastStepId!,
        screen_id: this.lastObs?.location.screen_id ?? null,
        title: mask(a.title),
        severity: a.severity,
        expected: mask(a.expected),
        actual: mask(a.actual),
        reported_steps: mask(a.steps),
        symptom_check: mask(a.symptom_check),
        evidence: [
          { kind: 'screenshot', image: shot.ref, step_id: this.lastStepId, caption: 'Screen when the suspect was reported' },
          { kind: 'step', step_id: this.lastStepId!, caption: 'Step that led here' },
        ],
        reported_at: nowIso(),
        gate: g.gate,
      },
    });
    const hint = await this.offlineSafe(() => this.link.rpc('finding.dedupe_hint', { finding_id: findingId }), {
      possible_duplicate: null,
    });
    if (g.gate.symptom?.answer !== 'yes')
      return {
        finding_id: findingId,
        status: 'rejected_at_gate',
        possible_duplicate: null,
        message: `Not recorded as a suspect: the screen doesn't show the symptom (${g.gate.symptom?.explanation ?? 'no answer'}). Check your last action really happened, then keep exploring.`,
      };
    return {
      finding_id: findingId,
      status: 'suspect',
      possible_duplicate: hint.possible_duplicate,
      message: hint.possible_duplicate
        ? `Recorded. It may duplicate "${hint.possible_duplicate.title}". Rover re-checks it on a fresh app. Keep exploring.`
        : 'Recorded with evidence. Rover re-checks it on a fresh app before anything is filed. Keep exploring.',
    };
  }
}
