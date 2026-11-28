// The session host: executes the brain's tools against the screen and records everything automatically
// (SPEC §6.3): screenshots, Midscene sub-steps, observations, screen identification, steps and usage.
// Runs inside `roverqa-agent run`, so the browser and the step log outlive each `claude --resume` part.
import {
  type ActVerification,
  type ArrivalChecklist,
  BrainConfig,
  DEFAULT_TIMEOUTS,
  type ElementOutcome,
  type FindingKind,
  type FindingTiming,
  GRACE_CHECK_MS,
  type ImageRef,
  type InteractivityConfidence,
  MCP_TOOLS,
  type McpToolInput,
  type McpToolName,
  type McpToolOutput,
  type Rect,
  type ResponseTiming,
  type RpcResult,
  type ScreenDescription,
  type ScreenElement,
  type ScreenObservation,
  type ShortlistTarget,
  Step,
  type SubStep,
  type SuspectReport,
  type Timeouts,
  type UsageRecord,
  type VisionCostPolicy,
} from '@roverqa/shared';
import type { SessionJournal } from '../brain/reset.js';
import { ActionCoverage, actionKindsOf, type BrowserAction, browserActionOf, personaStyle } from '../explore/actions.js';
import { ExplorationLedger, matchElement } from '../explore/checklist.js';
import { actionOutcome, classifyChange, type PixelDiff, pixelDiff } from '../explore/diff.js';
import { checkSingleGoal } from '../explore/goals.js';
import { RecentShots } from '../explore/reuse.js';

import { preferenceToggleOf, SetupChain } from '../explore/setup-chain.js';
import {
  type Expectation,
  mayBeInvisible,
  noReactionNote,
  responseNote,
  secondClickNote,
  secondClickTarget,
  verifyAct,
} from '../explore/verify.js';
import { hammingDistance, imageRefFor, padRect, perceptualHash } from '../image/png.js';
import { maskCredentials, maskDescription, maskNullable, maskOutcome, substituteCredentials } from '../masking/credentials.js';
import { CredentialFieldMasker } from '../masking/index.js';
import { type RecordedStep, runSuspectGate } from '../repro/gate.js';
import { describeActions } from '../runtime/dump.js';
import type { ActOutcome, Hands } from '../runtime/hands.js';
import { inputMoment, watchForChange } from '../runtime/response-probe.js';
import { OfflineError } from '../transport/client.js';
import { newId, nowIso } from '../util/ids.js';
import { hostLoad } from '../util/load.js';
import { checkSymptom, pickGreyZone } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import { canonicalText, type DescribeVocabulary, describeScreen, identityKey } from '../vision/describe.js';
import { carriesCredential, checkLoginScreen, credentialRefusal, describesLogin, replayTypesCredential } from '../vision/login.js';
import type { ControlLink } from './link.js';

type Location = McpToolOutput<'look'>['location'];
type ScreenView = McpToolOutput<'look'>;
type AtCapture = Step['screen_at_capture'];
type ActOutcomeMapped = import('../runtime/dump.js').MappedSubSteps;

function emptyDescription(): ScreenDescription {
  return {
    app_area: 'unknown',
    screen_kind: 'other',
    title: null,
    nav_selected: null,
    overlay: null,
    regions: [],
    primary_controls: [],
    anomalies: [],
    scrollable: { vertical: false, horizontal: false },
    more_content: { below: false, right: false },
    elements: [],
    counters: [],
    occlusions: [],
  };
}

/** Plan screenshots further than this (Hamming, 64-bit dHash) from the last identified one count as navigation. */
export const NAVIGATION_PHASH_DISTANCE = 10;

/** Hover pre-checks per screen arrival (each costs one locate call). */
export const HOVER_PROBES_PER_SCREEN = 3;
/** Push the shortlist into the act result after this many acts without a pick (the brain rarely asks itself). */
export const PUSH_SHORTLIST_EVERY_ACTS = 6;
/** Default personas get the action-coverage hint again after this many acts on the same screen. */
export const HINT_EVERY_ACTS = 3;
/** Renew the claim on the picked target every this many steps. */
export const CLAIM_RENEW_EVERY_STEPS = 3;
/** Acts the diversity brake refuses in a row before it lets one through (a dialog may need closing first). */
export const MAX_BRAKE_REFUSALS = 2;
/** Acts and scrolls kept for the suspect gate's walk-back (see walkBackTrigger()). */
export const STEP_HISTORY = 20;

/** The refusal the brain gets for an act inside the braked area that isn't a shortlist target. */
export function brakeHint(brake: { area: string; share: number }, elsewhere: ShortlistTarget[]): string {
  const ids = elsewhere
    .slice(0, 3)
    .map((t) => `${t.target_id} (${t.screen_name})`)
    .join(', ');
  return `Refused by the diversity brake: ${brake.area} has ${Math.round(brake.share * 100)}% of your steps (limit 25%), so acts in ${brake.area} that aren't a shortlist target are refused. Call pick_target with one of the targets elsewhere (${ids}); Rover routes you there. Not an app bug.`;
}

/** Options for one act() run. */
export interface ActRunOptions {
  /** What the act should lead to, when known (route edge, element with a known outcome). */
  expect?: Expectation | null;
  /** Recorded Midscene flow entries to replay instead of planning (route_to). */
  replay?: Record<string, unknown>[] | null;
  /** Intermediate route stop: confirm the predicted screen with one yes/no vision question instead of describe. */
  cheapCheck?: { screenId: string; name: string } | null;
}

interface Picked {
  targetId: string | null;
  screenId: string | null;
  element: string | null;
  claimId: string | null;
  stepsSinceRenew: number;
}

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
  /** `grace_ms` missing = no grace period (the second click follows the first after-screenshot at once). */
  timeouts: Pick<Timeouts, 'act_ms' | 'settle_ms'> & Partial<Pick<Timeouts, 'grace_ms' | 'slow_response_ms'>>;
  /** Brain switches the session host acts on (Round A). Absent: the schema defaults. */
  brain?: Pick<BrainConfig, 'context_reset' | 'autopilot_obvious_steps' | 'action_coverage_hints' | 'setup_chain_hints'>;
  /** The persona's prompt and habits, for persona-aware steering hints. */
  persona?: { name: string; system_prompt: string; hints: readonly string[] };
  /** The agent log: control calls that failed (an error answer each time; unreachable once until it answers again). */
  log?: (msg: string) => void;
}

const BRAIN_DEFAULTS = BrainConfig.parse({});

/** The session's brain switches, with schema defaults for whatever the context leaves out. */
export function brainSwitches(ctx: Pick<SessionContext, 'brain'>): NonNullable<SessionContext['brain']> {
  return { ...BRAIN_DEFAULTS, ...ctx.brain };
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
  /** Screen confirmed by a cheap route check (no description yet). */
  private currentScreen: { id: string; name: string } | null = null;
  /** The last act's outcome check (read by the findings gate). */
  lastActVerification: {
    stepId: string;
    verification: ActVerification;
    targetRect?: Rect | null;
    /** The screen right before the act, for the gate's before/after comparison. */
    before?: { png: Buffer; ref: ImageRef } | null;
    /**
     * Second click or no reaction (see act()): the screen at the end of the grace period after the first try, where
     * its symptom shows. Kept in memory; stored as a blob only when a report uses it.
     */
    firstTry?: { png: Buffer; ref: ImageRef };
    /** The screen after the whole act (after the second click, when there was one). */
    after?: { png: Buffer; ref: ImageRef };
    /** What was acted on and where (for timing findings). */
    instruction?: string;
    screenName?: string | null;
  } | null = null;
  /** The session's latest acts and scrolls, oldest first, for the gate's walk-back to the step that first showed a symptom. */
  private readonly stepHistory: RecordedStep[] = [];
  /** Slow-response findings raised in this session (screen + instruction), so a slow element is reported once. */
  private readonly slowRaised = new Set<string>();
  readonly ledger = new ExplorationLedger();
  /** Kinds of actions tried per screen (Round A, `brain.action_coverage_hints`). */
  readonly actionCoverage = new ActionCoverage();
  /** Acts per screen key since its last action-coverage hint. */
  private readonly actsSinceHint = new Map<string, number>();
  private shortlistState: { id: string; targets: ShortlistTarget[] } | null = null;
  /** The diversity brake from the latest shortlist: while the agent works in that area, every act says "move on". */
  private brake: { area: string; share: number } | null = null;
  private picked: Picked | null = null;
  /** Expectation for the next act (set by a pick whose element outcome is known). */
  private nextExpect: Expectation | null = null;
  private vocab: DescribeVocabulary | null = null;
  /** Screens the brain already got an arrival checklist for in this session. */
  private readonly arrivals = new Set<string>();
  private actsSincePick = 0;
  /** A shortlist the brain was shown (asked for or pushed) and hasn't answered with pick_target() yet. */
  private unansweredShortlist: ShortlistTarget[] | null = null;
  /** Acts refused in a row by the diversity brake (see brakeRefusal()). */
  private brakeRefusals = 0;
  /** Agent counters not yet attached to a step (see count()). */
  private readonly pendingCounters = new Map<string, number>();
  /** Recently described screenshots for describe reuse (vision_cost.identical_match: pixels). */
  private readonly recentShots: RecentShots<LastObservation>;

  /** Setup-chain hint state (brain.setup_chain_hints). */
  private readonly setupChain = new SetupChain();
  /** What happened so far, for the compact brief of an opt-in brain context reset. */
  private readonly journalAreas = new Map<string, number>();
  private readonly journalScreens = new Set<string>();
  private readonly journalSuspects: string[] = [];
  private readonly journalRecent: string[] = [];

  constructor(
    readonly ctx: SessionContext,
    private readonly hands: Hands,
    private readonly vision: VisionCaller,
    private readonly link: ControlLink,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    /** Clock for response times (tests pass a fake one that `sleep` advances). */
    private readonly now: () => number = Date.now,
  ) {
    this.recentShots = new RecentShots(ctx.cost.reuse_recent_descriptions ?? 4);
  }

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
      case 'shortlist':
        return this.shortlist();
      case 'pick_target':
        return this.pickTarget(args as McpToolInput<'pick_target'>);
      case 'checklist':
        return this.checklist();
      case 'recall':
        return this.recall((args as McpToolInput<'recall'>).area);
      case 'find_screen': {
        const a = args as McpToolInput<'find_screen'>;
        return this.offlineSafe('memory.find_screen', () => this.link.rpc('memory.find_screen', a), { matches: [] });
      }
      case 'report_suspect':
        return this.reportSuspect(args as McpToolInput<'report_suspect'>);
      case 'claim':
        return this.offlineSafe(
          'claim.acquire',
          () => this.link.rpc('claim.acquire', { job_id: this.ctx.jobId, area: (args as McpToolInput<'claim'>).area }),
          {
            claim_id: null,
            granted: false,
            held_by_other: false,
            expires_at: null,
          },
        );
      case 'release_claim':
        return this.offlineSafe('claim.release', () => this.link.rpc('claim.release', args as McpToolInput<'release_claim'>), {
          released: false,
        });
      case 'done':
        // Mission mode only: discovery ends on its timespan or a stop, never because the brain feels done.
        if (this.ctx.mode !== 'mission') return { acknowledged: false };
        this.doneResult = args as McpToolInput<'done'>;
        return { acknowledged: true };
    }
  }

  /**
   * A control call with a degrade: `fallback` when control is unreachable (decision P6), `onError` (default the same)
   * when it answered with an error or an answer that doesn't fit the contract. Both are logged (`controlFailed`).
   */
  private async offlineSafe<T>(method: string, fn: () => Promise<T>, fallback: T, onError: T = fallback): Promise<T> {
    try {
      const r = await fn();
      this.offlineLogged = false;
      return r;
    } catch (e) {
      return this.controlFailed(method, e) === 'offline' ? fallback : onError;
    }
  }

  /** Control was unreachable: logged once until a call succeeds again. */
  private offlineLogged = false;

  /**
   * Which way a control call failed: `offline` (an OfflineError: the designed degrade) or `error` (control answered
   * with an error, or with something the contract doesn't allow: a bug to look at, so it is logged every time).
   */
  private controlFailed(method: string, e: unknown): 'offline' | 'error' {
    if (e instanceof OfflineError) {
      if (!this.offlineLogged) this.ctx.log?.(`control unreachable (${method}): degrading until it answers again`);
      this.offlineLogged = true;
      return 'offline';
    }
    const msg = maskCredentials(e instanceof Error ? e.message : String(e), this.ctx.credentials);
    this.ctx.log?.(`control error on ${method}: ${msg}`.slice(0, 500));
    return 'error';
  }

  // ------------------------------------------------ steps ------------------------------------------------------

  /**
   * Count something for the run metrics (`RunMetrics.agent_counters`). Counters ride on the next step this session
   * finishes (`Step.result.counters`), so work between steps (a gate check, a brain restart) is attributed too.
   */
  count(name: string, n = 1): void {
    if (!(n > 0)) return;
    this.pendingCounters.set(name, (this.pendingCounters.get(name) ?? 0) + Math.round(n));
  }

  /** Counters waiting for the next step (for tests and the session log). */
  get pendingCounterSnapshot(): Record<string, number> {
    return Object.fromEntries(this.pendingCounters);
  }

  private drainCounters(): Record<string, number> | null {
    if (this.pendingCounters.size === 0) return null;
    const out = Object.fromEntries([...this.pendingCounters.entries()].sort(([a], [b]) => a.localeCompare(b)));
    this.pendingCounters.clear();
    return out;
  }

  private beginStep(): StepDraft {
    const now = Date.now();
    // The map grows during the run: refetch its vocabulary now and then.
    if (this.stepSeq > 0 && this.stepSeq % 25 === 0) this.vocab = null;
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
    draft.usage.push(this.usageRecord(draft.id, purpose, tokens, ms, calls));
  }

  private usageRecord(
    stepId: string | null,
    purpose: UsageRecord['purpose'],
    tokens: { input: number; output: number },
    ms: number,
    calls = 1,
  ): UsageRecord {
    return {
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
      step_id: stepId,
      vision_endpoint_id: this.ctx.visionEndpointId,
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      image_count: calls,
      duration_ms: Math.max(0, Math.round(ms)),
      cost_usd: null,
    };
  }

  private async capture(): Promise<{ png: Buffer; ref: ImageRef; ms: number }> {
    const t0 = Date.now();
    const { png, masked } = this.masker.shot(await this.hands.screenshot());
    const ref = imageRefFor(png, { masked });
    this.link.putBlob(ref.sha256, png, ref.mime);
    return { png, ref, ms: Date.now() - t0 };
  }

  /** A masked screenshot kept in memory only (grace-period checks): stored as a blob only if a report uses it. */
  private async peek(): Promise<{ png: Buffer; ref: ImageRef }> {
    const { png, masked } = this.masker.shot(await this.hands.screenshot());
    return { png, ref: imageRefFor(png, { masked }) };
  }

  private store(shot: { png: Buffer; ref: ImageRef }): void {
    this.link.putBlob(shot.ref.sha256, shot.png, shot.ref.mime);
  }

  /**
   * The grace period: check the screen every GRACE_CHECK_MS (local pixel diffs against `before`, no vision calls)
   * until it changes or `grace_ms` after the act have passed. Returns the first changed frame with its time from the
   * input (`zero`), and the last frame that still showed no change.
   */
  private async graceWait(
    before: Buffer,
    zero: number,
    actEnd: number,
  ): Promise<{ changed: { png: Buffer; ref: ImageRef } | null; quiet: { png: Buffer; ref: ImageRef } | null; responseMs: number | null }> {
    return watchForChange({
      now: () => this.now(),
      sleep: (ms) => this.sleep(ms),
      frame: () => this.peek(),
      changed: (f) => classifyChange(pixelDiff(before, f.png)) !== 'none',
      zero,
      windowStart: actEnd,
      graceMs: this.ctx.timeouts.grace_ms ?? 0,
      lookFirst: false,
    });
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
    const cost = this.ctx.cost;
    // Describe reuse. `pixels` (default): the screenshot equals (up to identical_max_changed_pixels) the last one or
    // one of the last few described ones. `phash`: the older coarse dHash match against the last one only.
    let older: LastObservation | null = null;
    let sameAsLast = false;
    if (cost.skip_identical && cost.identical_match === 'phash') {
      sameAsLast = !!prev && hammingDistance(prev.phash, phash) <= cost.identical_phash_distance;
    } else if (cost.skip_identical) {
      const hit = this.recentShots.find(shot.png, cost.identical_max_changed_pixels);
      if (hit && hit.age === 0 && prev && prev.description === hit.value.description) sameAsLast = true;
      else if (hit) older = hit.value;
    }
    if (sameAsLast && prev) {
      this.count('describe_reused');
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

    if (older) {
      // Seen moments ago (e.g. back on a list after a detail): reuse the description, but identify again so the
      // map records the visit and the transition as usual.
      this.count('describe_reused');
      const reused = older;
      const observation: ScreenObservation = {
        ...base,
        description_from: reused.id,
        description: reused.description,
        identity_key: identityKey(reused.description),
        canonical_text: canonicalText(reused.description),
      };
      this.link.sendDurable('observation', { observation });
      draft.observationIds.push(obsId);
      const t0 = Date.now();
      const { location, atCapture } = await this.identify(draft, observation, shot.png, predictedScreenId);
      const identifyMs = Date.now() - t0;
      this.lastObs = { id: obsId, phash, description: reused.description, location, atCapture };
      this.recentShots.touch(reused, (v) => ({ ...v, location, atCapture }));
      this.currentScreen = location.screen_id ? { id: location.screen_id, name: location.name ?? location.screen_id } : null;
      return { observation, location, atCapture, unchanged: false, describeMs: null, identifyMs };
    }

    const d = await describeScreen(this.vision, shot.png, {
      temperature: this.ctx.cost.describe_temperature,
      vocabulary: await this.vocabulary(),
      visualChecks: this.ctx.cost.ask_clipping_contrast,
    });
    this.count('describe_calls');
    this.usage(draft, 'describe', d.usage, d.ms);
    if (d.visual.clipping) this.count('describe_clipping');
    if (d.visual.low_contrast) this.count('describe_low_contrast');
    // The app can show a credential back (a search that repeats the query, a profile with a key): mask it before
    // the description goes anywhere (observation, canonical text, the map, the brain).
    const description = maskDescription(d.description, this.ctx.credentials);
    const observation: ScreenObservation = {
      ...base,
      description_from: null,
      description,
      identity_key: identityKey(description),
      canonical_text: canonicalText(description),
    };
    // Observations are sent before the step (and before identify) so control can always resolve references.
    this.link.sendDurable('observation', { observation });
    draft.observationIds.push(obsId);

    const t0 = Date.now();
    const { location, atCapture } = await this.identify(draft, observation, shot.png, predictedScreenId);
    const identifyMs = Date.now() - t0;
    this.lastObs = { id: obsId, phash, description, location, atCapture };
    if (cost.skip_identical && cost.identical_match === 'pixels') this.recentShots.add(shot.png, this.lastObs);
    this.currentScreen = location.screen_id ? { id: location.screen_id, name: location.name ?? location.screen_id } : null;
    return { observation, location, atCapture, unchanged: false, describeMs: d.ms, identifyMs };
  }

  /** Map vocabulary for the describe prompt: the job's areas plus control's live areas/overlays (fetched once). */
  private async vocabulary(): Promise<DescribeVocabulary> {
    if (this.vocab) return this.vocab;
    const v = await this.link.rpc('memory.vocabulary', { job_id: this.ctx.jobId }).catch((e: unknown) => {
      this.controlFailed('memory.vocabulary', e);
      return null;
    });
    const vocab = {
      areas: [...new Set([...this.ctx.vocabulary, ...(v?.areas ?? [])])],
      overlays: v?.overlays ?? [],
    };
    // A failed fetch is asked again at the next describe, not replaced by the job's list for the rest of the session.
    if (v) this.vocab = vocab;
    return vocab;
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
    } catch (e) {
      // Identification is deferred, control matches on upload (decision P6). Unreachable is `offline`; an error answer
      // is `control_error` (logged).
      const method = this.controlFailed('screen.identify', e) === 'offline' ? 'offline' : 'control_error';
      return {
        location: { screen_id: null, name: this.localName(observation.description), status: 'unknown', visits: 0, expected_screen: null },
        atCapture: { screen_id: null, name: null, is_new: false, method, similarity: null },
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
      } catch (e) {
        this.controlFailed('screen.resolve_grey_zone', e);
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

  /** Mask credential values in what the app or the vision model said about a step's result. */
  private maskResult(r: Step['result']): Step['result'] {
    const creds = this.ctx.credentials;
    return {
      ...r,
      summary: maskNullable(r.summary, creds),
      error: maskNullable(r.error, creds),
      ...(r.verification ? { verification: { ...r.verification, note: maskNullable(r.verification.note, creds) } } : {}),
    };
  }

  /** Mask credential values in text for the brain (every tool reply goes through this). */
  maskText(text: string): string {
    return maskCredentials(text, this.ctx.credentials);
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
    const counters = this.drainCounters();
    const step = Step.parse({
      id: draft.id,
      project_id: this.ctx.projectId,
      run_id: this.ctx.runId,
      job_id: this.ctx.jobId,
      session_id: this.ctx.sessionId,
      seq: draft.seq,
      tool,
      instruction: maskNullable(instruction, this.ctx.credentials),
      brain_thought: maskNullable(this.brainThought, this.ctx.credentials),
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
      result: { ...this.maskResult(result), ...(counters ? { counters } : {}) },
      vision_tokens: { ...draft.visionTokens, cache_read: 0, cache_write: 0 },
    });
    this.link.sendDurable('step', { step });
    this.noteJournal(step);
    if (draft.usage.length) this.link.sendDurable('usage', { records: draft.usage });
    this.brainThought = null;
    this.lastStepId = step.id;
    return step;
  }

  private noteJournal(step: Step): void {
    const here = this.lastObs;
    const area = here?.description.app_area ?? null;
    const screen = here?.location.name ?? null;
    if (area) this.journalAreas.set(area, (this.journalAreas.get(area) ?? 0) + 1);
    if (screen) this.journalScreens.add(screen);
    const what = step.instruction ? `${step.tool} "${step.instruction.slice(0, 120)}"` : step.tool;
    const v = step.result.verification;
    const outcome = v ? ` → ${v.outcome}` : step.result.status !== 'ok' ? ` → ${step.result.status}` : '';
    this.journalRecent.push(`#${step.seq} ${what}${outcome}${screen ? ` (on ${screen})` : ''}`);
    if (this.journalRecent.length > 5) this.journalRecent.shift();
  }

  /** The session so far, for the brain's compact brief after a context reset. */
  journal(): SessionJournal {
    return {
      steps: this.stepSeq,
      screen: this.lastObs?.location.name ?? this.currentScreen?.name ?? null,
      area: this.lastObs?.description.app_area ?? null,
      areas: [...this.journalAreas],
      screens: [...this.journalScreens],
      suspects: [...this.journalSuspects],
      recent: [...this.journalRecent],
    };
  }

  /** Area of the current screen (app_area of the last description). */
  get currentArea(): string | null {
    return this.lastObs?.description.app_area ?? null;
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
    return substituteCredentials(text, this.ctx.credentials);
  }

  /** A view of the current screen without a new step (or a look() when there is none yet). */
  private async currentView(): Promise<ScreenView> {
    if (!this.lastObs || this.stepSeq === 0) return this.look();
    return { location: this.lastObs.location, description: this.lastObs.description, unchanged: true, step_seq: this.stepSeq };
  }

  /** Ledger key of a screen: its map id, else its identity key. */
  private screenKey(o: { location: Location; description: ScreenDescription } | null): string {
    if (!o) return 'unknown';
    if (o.location.screen_id) return o.location.screen_id;
    const k = identityKey(o.description);
    return `${k.area}|${k.kind}|${k.overlay ?? ''}`;
  }

  private keyString(d: ScreenDescription): string {
    const k = identityKey(d);
    return `${k.area}|${k.kind}|${k.overlay ?? ''}`;
  }

  /** Identify navigating plan screenshots (SPEC §20) and attach them to their sub-steps. */
  private async planShots(
    draft: StepDraft,
    mapped: ActOutcomeMapped,
    refHash: string,
    offset: number,
  ): Promise<{ passed: Location[]; refHash: string }> {
    const passed: Location[] = [];
    const planIdx = [...mapped.planShots.keys()].sort((a, b) => a - b);
    for (const idx of planIdx) {
      const { png, masked } = this.masker.planShot(idx + offset, mapped.planShots.get(idx)!);
      const ref = imageRefFor(png, { masked });
      this.link.putBlob(ref.sha256, png, ref.mime);
      const sub = mapped.substeps[idx]!;
      sub.screenshot = ref;
      const h = perceptualHash(png);
      if (hammingDistance(h, refHash) > NAVIGATION_PHASH_DISTANCE) {
        const o = await this.observe(draft, { png, ref }, 'plan_screenshot', idx + offset);
        sub.observation_id = o.observation.id;
        if (!o.unchanged) passed.push(o.location);
        refHash = h;
      }
    }
    return { passed, refHash };
  }

  /**
   * May a credential be typed here? Yes on a screen described as the sign-in form; otherwise one yes/no question on
   * the screen as it is now (the description can miss a sign-in form, or be of an earlier screen). Anything but
   * "yes" refuses. The check's cost goes to the act's step, or on its own when the act is refused.
   */
  private async credentialGate(): Promise<{
    refusal: string | null;
    check: { tokens: { input: number; output: number }; ms: number } | null;
  }> {
    const d = this.lastObs?.description;
    if (d && describesLogin(d)) return { refusal: null, check: null };
    const shot = await this.peek();
    const a = await checkLoginScreen(this.vision, shot.png);
    if (a.ok) return { refusal: null, check: { tokens: a.usage, ms: a.ms } };
    this.count('credential_refused');
    this.link.sendDurable('usage', { records: [this.usageRecord(null, 'symptom_check', a.usage, a.ms)] });
    return { refusal: credentialRefusal(a.explanation), check: null };
  }

  private async rejectAct(hint: string): Promise<McpToolOutput<'act'>> {
    return {
      status: 'failed',
      summary: null,
      error: hint,
      actions: [],
      passed_through: [],
      screen: await this.currentView(),
      verification: null,
      rejected: hint,
    };
  }

  async act(
    instruction: string,
    tool: Step['tool'] = 'act',
    predictedScreenId: string | null = null,
    run: ActRunOptions = {},
  ): Promise<McpToolOutput<'act'>> {
    if (tool === 'act') {
      const g = checkSingleGoal(instruction);
      if (!g.ok) return this.rejectAct(g.hint!);
    }
    if (tool === 'act' && this.unansweredShortlist) {
      const refusal = this.brakeRefusal(instruction);
      if (refusal) return this.rejectAct(refusal);
      await this.implicitPick(instruction);
    }
    // A credential is typed only into the sign-in form: checked before anything is typed (SPEC §10).
    let loginCheck: { tokens: { input: number; output: number }; ms: number } | null = null;
    if (carriesCredential(instruction) || replayTypesCredential(run.replay)) {
      const gate = await this.credentialGate();
      if (gate.refusal) {
        this.nextExpect = null;
        return this.rejectAct(gate.refusal);
      }
      loginCheck = gate.check;
    }
    const expect = run.expect !== undefined ? run.expect : this.nextExpect;
    this.nextExpect = null;
    const prevObs = this.lastObs;
    const draft = this.beginStep();
    if (loginCheck) this.usage(draft, 'symptom_check', loginCheck.tokens, loginCheck.ms);
    const before = await this.capture();
    const beforeHash = perceptualHash(before.png);
    const actOpts = { timeoutMs: this.ctx.timeouts.act_ms, credentials: this.ctx.credentials };
    const text = this.substituteCredentials(instruction);

    const browser = tool === 'act' ? this.browserActionFor(instruction) : null;
    let actStart = this.now();
    let outcome = browser
      ? await this.browserAct(browser)
      : run.replay?.length
        ? await this.hands.replay(run.replay, actOpts)
        : await this.hands.act(text, actOpts);
    // A replay that broke (an entry Midscene can't run any more) falls back to planning the edge's action once.
    if (run.replay?.length && outcome.status === 'failed') {
      actStart = this.now();
      outcome = await this.hands.act(text, actOpts);
    }
    // Whatever the hands adapter reports carries references, never values (errors and locate prompts included).
    outcome = maskOutcome(outcome, this.ctx.credentials);
    // Response times count from the input, not from the end of the act: Midscene waits for navigation and network
    // idle after an action before it returns, and planShots below may call the vision model.
    const actReturned = this.now();
    const zero = inputMoment(outcome, actStart, actReturned);
    const substeps = [...outcome.mapped.substeps];
    this.masker.beginAct(outcome.mapped.substeps, before.png);
    let actMs = outcome.ms;
    if (outcome.mapped.tokens.calls) this.usage(draft, 'plan', outcome.mapped.tokens, outcome.ms, outcome.mapped.tokens.calls);
    let { passed: passedThrough, refHash } = await this.planShots(draft, outcome.mapped, beforeHash, 0);

    this.masker.endAct();
    const actEnd = this.now();
    if (this.ctx.timeouts.settle_ms > 0) await this.sleep(this.ctx.timeouts.settle_ms);
    let after: { png: Buffer; ref: ImageRef; ms: number } = await this.capture();
    const firstLook = this.now();
    let diff: PixelDiff = pixelDiff(before.png, after.png);
    let change = classifyChange(diff);
    let retried = false;
    // Acts whose effect must show: not a hover, Escape or wait (may be invisible) and not a browser action (Back,
    // resize: retrying one through Midscene would do something else). Only these are timed and retried.
    const timed = !mayBeInvisible(instruction) && !browser;
    const graceMs = this.ctx.timeouts.grace_ms ?? 0;
    const slowMs = this.ctx.timeouts.slow_response_ms ?? DEFAULT_TIMEOUTS.slow_response_ms;
    const timing = (reaction: ResponseTiming['reaction'], responseMs: number | null, graceUsed: boolean): ResponseTiming => ({
      reaction,
      response_ms: responseMs,
      grace_used: graceUsed,
      grace_ms: graceMs,
      check_ms: GRACE_CHECK_MS,
      slow_response_ms: slowMs,
      host_load: hostLoad(),
    });
    let response: ResponseTiming | null = null;
    // Last frame of the grace period that still showed no change (in memory; evidence for timing findings).
    let quiet: { png: Buffer; ref: ImageRef } | null = null;
    if (timed && change !== 'none') {
      // From the input to the first look, without the plan screenshots between the act's return and its end (Rover's
      // own vision calls, not the app's time).
      response = timing('immediate', Math.max(0, Math.round(actReturned - zero + (firstLook - actEnd))), false);
    } else if (timed && graceMs > 0) {
      // Grace period: a dialog or page that takes longer than settle_ms to render is not an ignored click.
      this.count('grace_used');
      const g = await this.graceWait(before.png, zero, actEnd);
      quiet = g.quiet ?? { png: after.png, ref: after.ref };
      if (g.changed) {
        // The first changed frame is the act's after-screenshot.
        this.store(g.changed);
        after = { ...g.changed, ms: after.ms };
        diff = pixelDiff(before.png, after.png);
        change = classifyChange(diff);
        response = timing('within_grace', g.responseMs, true);
        this.count('grace_changed');
      }
    }
    // Second click (the retry hit the same element): keeps the screen at the end of the grace period after the
    // first try, which is what such a symptom shows, and how many sub-steps the first try had (for the repro).
    let firstTry: { png: Buffer; ref: ImageRef; substeps: number } | null = null;
    // Act-outcome check, part 1 (spec §22): nothing visible changed within the grace period, whatever Midscene said.
    // Retry once with deep-locate (crop + re-locate every target): R1's false positives were clicks that missed
    // small row links.
    if (change === 'none' && timed) {
      retried = true;
      const firstAfter = quiet ?? { png: after.png, ref: after.ref };
      const second = maskOutcome(await this.hands.act(text, { ...actOpts, deepLocate: true }), this.ctx.credentials);
      const offset = substeps.length;
      for (const sub of second.mapped.substeps) substeps.push({ ...sub, index: sub.index + offset });
      actMs += second.ms;
      if (second.mapped.tokens.calls) this.usage(draft, 'plan', second.mapped.tokens, second.ms, second.mapped.tokens.calls);
      const shifted = { ...second.mapped, substeps: substeps.slice(offset) };
      this.masker.beginAct(shifted.substeps, before.png);
      const more = await this.planShots(draft, shifted, refHash, offset);
      this.masker.endAct();
      passedThrough = [...passedThrough, ...more.passed];
      refHash = more.refHash;
      outcome = { ...second, mapped: { ...second.mapped, substeps } };
      if (this.ctx.timeouts.settle_ms > 0) await this.sleep(this.ctx.timeouts.settle_ms);
      after = await this.capture();
      diff = pixelDiff(before.png, after.png);
      change = classifyChange(diff);
      // Same element both times: the app ignored the first click for the whole grace period (second_click), or
      // didn't react at all (none). A retry elsewhere corrected a missed first click: not an app bug.
      const same = secondClickTarget(substeps.slice(0, offset), substeps.slice(offset));
      response = timing(!same ? 'retry_elsewhere' : change !== 'none' ? 'second_click' : 'none', null, graceMs > 0);
      if (same) firstTry = { png: firstAfter.png, ref: firstAfter.ref, substeps: offset };
    }
    this.lastScreenshot = after;

    // Intermediate route stop: one yes/no question instead of a full describe (vision cost rule 1).
    let o: ObserveResult | null = null;
    let cheap: { ok: boolean; note: string; target: { screenId: string; name: string } } | null = null;
    const target = run.cheapCheck;
    if (target && change !== 'none') {
      const a = await checkSymptom(this.vision, after.png, `Is this the "${target.name}" screen of the app?`);
      this.usage(draft, 'symptom_check', a.usage, a.ms);
      cheap = { ok: a.answer === 'yes', note: a.explanation, target };
    }
    // The route stop the yes/no check confirmed; without it, `o` (a full observe) says where the act landed.
    const reached = cheap?.ok ? cheap.target : null;
    const landedOn = (): { screenId: string; name: string } => {
      if (!reached) throw new Error('internal: an act with neither an observation nor a confirmed route stop');
      return reached;
    };
    let atCapture: AtCapture;
    if (reached) {
      atCapture = {
        screen_id: reached.screenId,
        name: reached.name,
        is_new: false,
        method: 'route_prediction',
        similarity: null,
      };
    } else {
      o = await this.observe(draft, after, tool === 'route_to' ? 'route_check' : 'after_act', null, undefined, predictedScreenId);
      atCapture = o.atCapture;
    }
    if (reached) {
      // The screen is known; the next observe must describe it again (no reuse of the old screen's description).
      this.lastObs = null;
      this.currentScreen = { id: reached.screenId, name: reached.name };
    }

    const afterScreenId = o ? o.location.screen_id : landedOn().screenId;
    const outcomeClass = actionOutcome(
      change,
      prevObs && o
        ? {
            beforeKey: this.keyString(prevObs.description),
            afterKey: this.keyString(o.observation.description),
            beforeScreen: prevObs.location.screen_id,
            afterScreen: o.location.screen_id,
          }
        : null,
    );
    const v = cheap
      ? {
          verification: {
            outcome: outcomeClass,
            verified: cheap.ok,
            method: 'vision' as const,
            retried,
            note: cheap.ok ? `reached ${cheap.target.name}` : `expected ${cheap.target.name}: ${cheap.note}`,
          },
          vision: null,
        }
      : await verifyAct(this.vision, {
          instruction,
          outcome: outcomeClass,
          retried,
          expect,
          afterScreenId,
          afterPng: after.png,
          changedBox: diff.box ? padRect(diff.box, 24, this.hands.viewport) : null,
        });
    if (v.vision) this.usage(draft, 'symptom_check', v.vision.usage, v.vision.ms);
    let verification: ActVerification = response ? { ...v.verification, response } : v.verification;
    if (firstTry && response?.reaction === 'second_click') {
      const n = secondClickNote(graceMs);
      verification = {
        ...verification,
        note: v.verification.note ? `${n} ${v.verification.note}` : n,
        first_try_substeps: firstTry.substeps,
      };
    } else if (firstTry && response?.reaction === 'none') {
      verification = { ...verification, note: noReactionNote(graceMs), first_try_substeps: firstTry.substeps };
    } else if (response?.reaction === 'within_grace') {
      const n = responseNote(response);
      verification = { ...verification, note: v.verification.note ? `${n} ${v.verification.note}` : n };
    }

    // Classification by trying (spec §21.3): report what the element did.
    if (prevObs && tool === 'act') this.reportElementOutcome(draft.id, prevObs, instruction, substeps, outcomeClass, verification, o);
    if (prevObs && tool === 'act') {
      for (const k of actionKindsOf(instruction, substeps, browser)) this.count(`action_kind.${k}`);
      this.actionCoverage.note(this.screenKey(prevObs), actionKindsOf(instruction, substeps, browser));
    }

    const result: Step['result'] = { status: outcome.status, summary: outcome.summary, error: outcome.error, verification };
    this.finishStep(
      draft,
      tool,
      instruction,
      { actMs, screenshotMs: before.ms + after.ms, describeMs: o?.describeMs ?? null, identifyMs: o?.identifyMs ?? null },
      substeps,
      before.ref,
      after.ref,
      atCapture,
      result,
    );
    const pointer = [...substeps].reverse().find((s) => s.kind === 'action' && s.rect);
    this.lastActVerification = {
      stepId: draft.id,
      verification,
      targetRect: pointer?.rect ?? null,
      before: { png: before.png, ref: before.ref },
      ...(firstTry ? { firstTry: { png: firstTry.png, ref: firstTry.ref } } : {}),
      after: { png: after.png, ref: after.ref },
      instruction,
      screenName: prevObs?.location.name ?? null,
    };
    this.recordStep({
      stepId: draft.id,
      verification,
      instruction,
      before: { png: before.png, ref: before.ref },
      after: { png: after.png, ref: after.ref },
      screenId: o?.location.screen_id ?? run.cheapCheck?.screenId ?? null,
    });
    this.renewClaim();
    // Only a change first seen in the grace period is a suspect. An immediate time is an upper bound (the change came
    // at some point inside the act, e.g. while text was typed), so it is recorded but never raised on its own.
    if (response?.reaction === 'within_grace' && (response.response_ms ?? 0) > slowMs) {
      this.raiseSlowResponse(draft.id, instruction, prevObs, response, before, quiet, after);
    }

    const screen: ScreenView = o
      ? this.view(o, draft.seq)
      : {
          location: { screen_id: landedOn().screenId, name: landedOn().name, status: 'known', visits: 0, expected_screen: null },
          description: prevObs?.description ?? emptyDescription(),
          unchanged: false,
          step_seq: draft.seq,
        };
    let passed = passedThrough;
    if (o) {
      // The final screen is reported separately; don't list it as passed through too.
      passed = passedThrough.filter(
        (l, i) => i < passedThrough.length - 1 || l.screen_id !== o!.location.screen_id || l.name !== o!.location.name,
      );
      // The after-shot usually equals this act's last plan screenshot, so observe() reused that description. For the
      // brain, "unchanged" means unchanged since the step began, and a screen first seen inside this act is still new.
      if (o.unchanged && hammingDistance(beforeHash, perceptualHash(after.png)) > this.ctx.cost.identical_phash_distance) {
        screen.unchanged = false;
        const lastPassed = passedThrough[passedThrough.length - 1];
        if (lastPassed?.status === 'new' && lastPassed.screen_id === o.location.screen_id)
          screen.location = { ...screen.location, status: 'new' };
      }
      if (change === 'none') screen.unchanged = true;
    }
    // Arrival checklist (spec §21.6) on the first arrival at a screen, so depth doesn't depend on the brain asking.
    let checklist: ArrivalChecklist | null = null;
    if (o && tool === 'act' && outcomeClass === 'exit' && this.lastObs) {
      const key = this.screenKey(this.lastObs);
      if (!this.arrivals.has(key)) {
        this.arrivals.add(key);
        checklist = this.ledger.checklist({ id: o.location.screen_id, name: o.location.name, key }, o.observation.description);
      }
    }
    // Steering loop (spec §21.2): headless brains rarely call shortlist() on their own, so offer it when the brain
    // hasn't picked a target for a while or this screen's checklist is exhausted.
    let shortlist: McpToolOutput<'shortlist'> | null = null;
    if (tool === 'act') {
      this.actsSincePick++;
      const here = this.lastObs;
      const screenDone =
        !!here &&
        this.ledger.checklist({ id: here.location.screen_id, name: here.location.name, key: this.screenKey(here) }, here.description).done;
      if (this.actsSincePick >= PUSH_SHORTLIST_EVERY_ACTS || screenDone || this.inBrakedArea()) {
        const s = await this.shortlist();
        if (s.targets.length) {
          shortlist = s;
          this.actsSincePick = 0;
        }
      }
    }
    const hint = tool === 'act' ? this.actionHint(!!checklist) : null;
    if (hint && checklist) checklist = { ...checklist, hints: [...(checklist.hints ?? []), hint] };
    const hints: string[] = hint ? [hint] : [];
    if (tool === 'act' && brainSwitches(this.ctx).setup_chain_hints && this.lastObs) {
      const toggled = outcome.status === 'ok' ? preferenceToggleOf(instruction) : null;
      if (toggled) this.count('preference_toggles');
      const chainHint = this.setupChain.step(this.screenKey(this.lastObs), this.lastObs.description, toggled);
      if (chainHint) {
        hints.push(chainHint);
        this.count('setup_chain_hints');
      }
    }
    const out: McpToolOutput<'act'> = {
      status: outcome.status,
      summary: outcome.summary,
      error: outcome.error,
      actions: describeActions(substeps),
      passed_through: passed,
      screen,
      verification,
      rejected: null,
      checklist,
      shortlist,
      ...(hints.length ? { hints } : {}),
    };
    return shortlist && tool === 'act' ? this.autopilot(out, shortlist) : out;
  }

  /**
   * Opt-in (brain.autopilot_obvious_steps): when this screen's checklist is exhausted and memory offers exactly one
   * target, pick it and route there without a brain round trip. The act's own result (verification, passed-through
   * screens) is kept; the screen, checklist and a hint describe where the agent went. Nothing is judged differently:
   * suspects still come only from the brain via report_suspect() and the gate.
   */
  private async autopilot(out: McpToolOutput<'act'>, s: McpToolOutput<'shortlist'>): Promise<McpToolOutput<'act'>> {
    if (!brainSwitches(this.ctx).autopilot_obvious_steps) return out;
    const here = this.lastObs;
    const obvious =
      out.status === 'ok' &&
      s.targets.length === 1 &&
      out.screen.location.status !== 'new' &&
      !!here &&
      this.ledger.checklist({ id: here.location.screen_id, name: here.location.name, key: this.screenKey(here) }, here.description).done;
    if (!obvious) return out;
    const t = s.targets[0]!;
    const p = await this.pickTarget({
      target_id: t.target_id,
      why: `(autopilot) nothing left on this screen; the only target: ${t.reason}`,
    });
    const steps = p.route?.steps_total ?? 0;
    this.count('autopilot_steps', Math.max(1, steps));
    const o = p.route?.outcome ?? 'already_there';
    const there = o === 'arrived' || o === 'already_there';
    const where =
      o === 'arrived'
        ? `routed there (${steps} step${steps === 1 ? '' : 's'})`
        : o === 'already_there'
          ? 'is already there'
          : `tried to route there, but the route ${o === 'failed' ? 'failed (a known path that fails is itself suspicious)' : 'is unknown'}; you are on ${p.screen.location.name ?? 'an unknown screen'}`;
    const first = there && p.element ? ` Try "${p.element}" first.` : '';
    const hint = `Autopilot: nothing was left on the last screen and memory had one target (${t.screen_name}${t.element ? `: ${t.element.label}` : ''}), so Rover picked it and ${where}.${first}`;
    return { ...out, screen: p.screen, checklist: p.checklist, shortlist: null, hints: [...(out.hints ?? []), hint] };
  }

  /** The browser action an act asks for, when action-coverage is on and the hands can do it. */
  private browserActionFor(instruction: string): BrowserAction | null {
    if (!brainSwitches(this.ctx).action_coverage_hints || !this.hands.browserAction) return null;
    return browserActionOf(instruction);
  }

  /** Run a browser action as one recorded sub-step. */
  private async browserAct(a: BrowserAction): Promise<ActOutcome> {
    const t0 = Date.now();
    const r = await this.hands.browserAction!(a).catch((e: Error) => ({ ok: false, detail: e.message.slice(0, 300) }));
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

  /**
   * One short "not tried here yet" line about kinds of actions on the current screen (Round A). The chaos-monkey and
   * keyboard-only personas get it after every act; others on arrival and then every HINT_EVERY_ACTS acts.
   */
  private actionHint(arrival: boolean): string | null {
    const here = this.lastObs;
    if (!here || !brainSwitches(this.ctx).action_coverage_hints) return null;
    const key = this.screenKey(here);
    const style = personaStyle(this.ctx.persona);
    const since = (this.actsSinceHint.get(key) ?? HINT_EVERY_ACTS) + 1;
    if (style === 'default' && !arrival && since <= HINT_EVERY_ACTS) {
      this.actsSinceHint.set(key, since);
      return null;
    }
    const hint = this.actionCoverage.hint(key, here.description, style);
    if (!hint) return null;
    this.actsSinceHint.set(key, 0);
    this.count('action_hints');
    return hint;
  }

  /**
   * The brain acted after seeing a shortlist without calling pick_target(): record its choice anyway, so steering
   * can compare shortlist picks with overrides (spec §21.2). An act naming a target's element, screen or area counts
   * as that shortlist pick; anything else is an override with the instruction as its reason.
   */
  private async implicitPick(instruction: string): Promise<void> {
    const hit = this.shortlistHit(instruction);
    this.unansweredShortlist = null;
    this.brakeRefusals = 0;
    const why = `(implicit, from the act) ${instruction}`.slice(0, 300);
    const pick = await this.link
      .rpc('steer.pick', {
        job_id: this.ctx.jobId,
        shortlist_id: this.shortlistState?.id ?? null,
        target_id: hit?.target_id ?? null,
        override: hit ? null : { screen_id: this.currentScreenId(), element_label: null, description: instruction.slice(0, 300) },
        free: false,
        why,
      })
      .catch((e: unknown) => {
        this.controlFailed('steer.pick', e);
        return null;
      });
    this.actsSincePick = 0;
    this.picked = {
      targetId: hit?.target_id ?? null,
      screenId: hit?.screen_id ?? this.currentScreenId(),
      element: hit?.element?.label ?? null,
      claimId: pick?.claim_id ?? null,
      stepsSinceRenew: 0,
    };
  }

  /** The unanswered shortlist's target an act names (its element, or another screen's area or screen name). */
  private shortlistHit(instruction: string): ShortlistTarget | undefined {
    const targets = this.unansweredShortlist ?? [];
    const text = instruction.toLowerCase();
    const has = (v: string | null | undefined) => !!v && v.length > 1 && text.includes(v.toLowerCase());
    return (
      targets.find((t) => has(t.element?.label)) ??
      targets.find((t) => t.screen_id !== this.currentScreenId() && (has(t.area) || has(t.screen_name.split(' › ')[0])))
    );
  }

  /**
   * The diversity brake is a hard limit (spec §21.2): inside the braked area, an act that isn't one of the shortlist's
   * targets elsewhere is refused with a hint. R2: the brain overrode 15 of 28 pushed shortlists back into the braked
   * area. At most MAX_BRAKE_REFUSALS in a row, so an open dialog or a half-filled form can still be finished.
   */
  private brakeRefusal(instruction: string): string | null {
    if (!this.brake || !this.inBrakedArea() || this.shortlistHit(instruction)) return null;
    // Escape and Back are how an agent leaves a dialog or a record: never refused.
    if (/^\s*(press (the )?(escape|esc)\b|go back\b|navigate back\b|press back\b)/i.test(instruction)) return null;
    const norm = (v: string) => v.trim().toLowerCase().replace(/s$/, '');
    const elsewhere = (this.unansweredShortlist ?? []).filter((t) => norm(t.area) !== norm(this.brake!.area));
    if (elsewhere.length === 0 || this.brakeRefusals >= MAX_BRAKE_REFUSALS) return null;
    this.brakeRefusals++;
    return brakeHint(this.brake, elsewhere);
  }

  /** Report the element an act tried and what it did (spec §21.3). Never a suspect: findings checks decide. */
  private reportElementOutcome(
    stepId: string,
    prev: LastObservation,
    instruction: string,
    substeps: SubStep[],
    outcome: ActVerification['outcome'],
    verification: ActVerification,
    o: ObserveResult | null,
  ): void {
    const key = this.screenKey(prev);
    const typed = substeps
      .filter((s) => s.kind === 'action' && s.action_type === 'Input')
      .map((s) => ({
        field: (s.locate_prompt && matchElement(prev.description, s.locate_prompt)?.label) ?? s.locate_prompt,
        text: s.typed_text ?? '',
      }));
    this.ledger.noteInstruction(key, instruction, typed);
    const prompts = substeps.filter((s) => s.kind === 'action' || s.kind === 'locate').map((s) => s.locate_prompt);
    const el: ScreenElement | null =
      (this.picked?.element && prev.description.elements.find((e) => e.label.toLowerCase() === this.picked!.element!.toLowerCase())) ||
      matchElement(prev.description, instruction, ...prompts);
    if (!el) return;
    this.ledger.markTried(key, el.label);
    if (this.picked?.element && el.label.toLowerCase() === this.picked.element.toLowerCase()) this.picked.element = null;
    const confidence = this.ledger.of(key).confidence.get(el.label.toLowerCase()) ?? el.confidence;
    // A confident-looking control that does nothing, even after the deep-locate retry, is a dead-control candidate.
    const kind: ElementOutcome['outcome'] =
      outcome === 'inert' && confidence === 'high' && verification.retried ? 'dead_control_candidate' : outcome;
    this.sendElementOutcome({
      step_id: stepId,
      screen_id: prev.location.screen_id,
      observation_id: prev.id,
      element: { label: el.label, type: el.type, region: el.region },
      probe: 'act',
      outcome: kind,
      to_screen_id: outcome === 'exit' ? (o?.location.screen_id ?? null) : null,
      to_observation_id: outcome === 'inert' ? null : (o?.observation.id ?? null),
      confidence_after: confidence,
    });
  }

  private sendElementOutcome(p: Omit<ElementOutcome, 'id' | 'project_id' | 'job_id' | 'session_id' | 'at'>): void {
    this.link.sendDurable('element.outcome', {
      outcome: {
        id: newId('elementOutcome'),
        project_id: this.ctx.projectId,
        job_id: this.ctx.jobId,
        session_id: this.ctx.sessionId,
        at: nowIso(),
        ...p,
      },
    });
  }

  private renewClaim(): void {
    const p = this.picked;
    if (!p?.claimId) return;
    if (++p.stepsSinceRenew < CLAIM_RENEW_EVERY_STEPS) return;
    p.stepsSinceRenew = 0;
    void this.link.rpc('claim.renew', { claim_id: p.claimId }).catch((e: unknown) => {
      this.controlFailed('claim.renew', e);
    });
  }

  async scroll(direction: McpToolInput<'scroll'>['direction'], amount: McpToolInput<'scroll'>['amount']): Promise<ScreenView> {
    const draft = this.beginStep();
    const prior = this.lastScreenshot;
    const t0 = Date.now();
    await this.hands.scroll(direction, amount);
    const actMs = Date.now() - t0;
    const shot = await this.capture();
    this.lastScreenshot = shot;
    const vertical = direction === 'up' && amount === 'to_end' ? 0 : null;
    const horizontal = direction === 'left' && amount === 'to_end' ? 0 : null;
    // Scrolling stays on the same screen: predict it, so a wavering kind doesn't split the map.
    const o = await this.observe(draft, shot, 'after_act', null, { vertical, horizontal }, this.currentScreenId());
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
    // A scroll can cause a bug too (lazy loading, sticky headers) or reveal one: the walk-back may make it the trigger.
    if (prior)
      this.recordStep({
        stepId: draft.id,
        verification: null,
        instruction: `scroll ${direction} ${amount}`,
        before: { png: prior.png, ref: prior.ref },
        after: { png: shot.png, ref: shot.ref },
        screenId: o.location.screen_id,
      });
    return this.view(o, draft.seq);
  }

  private recordStep(s: RecordedStep): void {
    this.stepHistory.push(s);
    if (this.stepHistory.length > STEP_HISTORY) this.stepHistory.shift();
  }

  /**
   * route_to (spec §21.5): replay the known path from memory without the brain per step. Each hop replays its
   * recorded Midscene flow (one locate per action, no planning); intermediate stops are confirmed with one yes/no
   * vision question, the final stop is described and identified. A hop that lands elsewhere is reported as a broken
   * edge (a finding candidate for control), and the replay stops there.
   */
  async routeTo(screenId: string): Promise<McpToolOutput<'route_to'>> {
    const from = this.currentScreenId();
    if (from === screenId) return { outcome: 'arrived', steps_total: 0, failed_at_step: null, screen: await this.currentView() };
    let route: Awaited<ReturnType<typeof this.link.rpc<'memory.route'>>>;
    try {
      route = await this.link.rpc('memory.route', { from_screen_id: from, to_screen_id: screenId });
    } catch (e) {
      this.controlFailed('memory.route', e);
      return { outcome: 'no_path', steps_total: 0, failed_at_step: null, screen: await this.currentView() };
    }
    if (route.path.length === 0) return { outcome: 'no_path', steps_total: 0, failed_at_step: null, screen: await this.currentView() };
    // A path from the app's start (the sign-in screen) or from another screen can't be replayed from here: its first
    // hop would act on the wrong screen (a sign-in hop replayed while signed in typed the password into a settings field).
    if (from !== null && (route.from_start || route.path[0]!.from_screen_id !== from))
      return { outcome: 'no_path', steps_total: 0, failed_at_step: null, screen: await this.currentView() };
    let last: McpToolOutput<'act'> | null = null;
    for (let i = 0; i < route.path.length; i++) {
      if (this.stopRequested) throw new StopRequested();
      const hop = route.path[i]!;
      const name = this.nameOf(hop.to_screen_id);
      const final = i === route.path.length - 1;
      last = await this.act(hop.action, 'route_to', hop.to_screen_id, {
        expect: { kind: 'screen', screenId: hop.to_screen_id, name },
        replay: hop.replay.length ? hop.replay : null,
        cheapCheck: final ? null : { screenId: hop.to_screen_id, name },
      });
      // Refused before acting (a credential off the sign-in form): nothing happened, so no edge is broken.
      if (last.rejected) return { outcome: 'failed', steps_total: route.path.length, failed_at_step: i, screen: last.screen };
      const v = last.verification;
      const arrived = last.screen.location.screen_id === hop.to_screen_id || v?.verified === true;
      if (last.status === 'failed' || !arrived) {
        if (!final && last.screen.location.screen_id === hop.to_screen_id) continue;
        // Where are we really? A cheap-check miss has no description yet.
        const here = this.lastObs ? last.screen : await this.look('route_check');
        this.link.sendDurable('route.edge_broken', {
          edge: {
            id: newId('elementOutcome'),
            project_id: this.ctx.projectId,
            job_id: this.ctx.jobId,
            session_id: this.ctx.sessionId,
            step_id: this.lastStepId!,
            transition_id: hop.transition_id,
            expected_screen_id: hop.to_screen_id,
            actual_screen_id: here.location.screen_id,
            observation_id: this.lastObs?.id ?? null,
            at: nowIso(),
          },
        });
        return { outcome: 'failed', steps_total: route.path.length, failed_at_step: i, screen: here };
      }
    }
    return { outcome: 'arrived', steps_total: route.path.length, failed_at_step: null, screen: last!.screen };
  }

  /** Spec §21.8 "move on": the current screen is in the area the last shortlist braked. */
  private inBrakedArea(): boolean {
    const name = this.lastObs?.location.name;
    if (!this.brake || !name) return false;
    const norm = (v: string) => v.trim().toLowerCase().replace(/s$/, '');
    return norm(name.split(' › ')[0]!) === norm(this.brake.area);
  }

  private currentScreenId(): string | null {
    return this.lastObs?.location.screen_id ?? this.currentScreen?.id ?? null;
  }

  // --------------------------------------------- steering loop ------------------------------------------------

  /** Shortlist of scored targets from control (spec §21.2). Offline: an empty list and free exploration. */
  async shortlist(): Promise<McpToolOutput<'shortlist'>> {
    let r: RpcResult<'steer.shortlist'>;
    try {
      r = await this.link.rpc('steer.shortlist', { job_id: this.ctx.jobId, screen_id: this.currentScreenId(), limit: 5 });
    } catch (e) {
      this.controlFailed('steer.shortlist', e);
      this.shortlistState = null;
      return {
        targets: [],
        brake: null,
        free_exploration: { offered: true, reason: 'Memory has no shortlist right now: work through checklist() on this screen.' },
      };
    }
    this.shortlistState = { id: r.shortlist_id, targets: r.targets };
    this.brake = r.brake;
    this.unansweredShortlist = r.targets.length ? r.targets : null;
    return { targets: r.targets, brake: r.brake, free_exploration: r.free_exploration };
  }

  /**
   * The brain's pick (spec §21.2): record it with control (which claims the target), route there automatically,
   * run the hover pre-check and return the arrival checklist.
   */
  async pickTarget(a: McpToolInput<'pick_target'>): Promise<McpToolOutput<'pick_target'>> {
    const target = a.target_id ? (this.shortlistState?.targets.find((t) => t.target_id === a.target_id) ?? null) : null;
    if (a.target_id && !target && !a.override)
      throw new Error(`Unknown target_id "${a.target_id}". Call shortlist() and use one of its ids, or override.`);
    if (a.override && !target && (!a.override.screen_id || a.override.screen_id === this.currentScreenId())) {
      const refusal = this.unansweredShortlist ? this.brakeRefusal(`${a.override.element ?? ''} ${a.override.description}`) : null;
      if (refusal) throw new Error(refusal);
    }
    const free = !!a.free && !target && !a.override;
    const pick = await this.link
      .rpc('steer.pick', {
        job_id: this.ctx.jobId,
        shortlist_id: this.shortlistState?.id ?? null,
        target_id: target?.target_id ?? null,
        override: a.override
          ? { screen_id: a.override.screen_id ?? null, element_label: a.override.element ?? null, description: a.override.description }
          : null,
        free,
        why: a.why,
      })
      .catch((e: unknown) => {
        this.controlFailed('steer.pick', e);
        return null;
      });
    const kind = pick?.kind ?? (target ? (target.random ? 'random' : 'shortlist') : a.override ? 'override' : 'free');
    const screenId = target?.screen_id ?? a.override?.screen_id ?? null;
    const element = target?.element?.label ?? a.override?.element ?? null;
    this.actsSincePick = 0;
    this.unansweredShortlist = null;
    this.brakeRefusals = 0;
    this.picked = { targetId: target?.target_id ?? null, screenId, element, claimId: pick?.claim_id ?? null, stepsSinceRenew: 0 };

    let route: McpToolOutput<'pick_target'>['route'] = null;
    let screen: ScreenView;
    if (screenId && screenId !== this.currentScreenId()) {
      const r = await this.routeTo(screenId);
      route = { outcome: r.outcome, steps_total: r.steps_total, failed_at_step: r.failed_at_step };
      screen = r.screen;
    } else {
      screen = await this.currentView();
      if (screenId) route = { outcome: 'already_there', steps_total: 0, failed_at_step: null };
    }
    const checklist = await this.checklist();
    return {
      kind,
      // No answer from control, no claim: not granted (another agent may be on the same target).
      granted: pick?.granted ?? false,
      held_by_other: pick?.held_by_other ?? false,
      element,
      route,
      screen,
      checklist,
    };
  }

  /** Arrival checklist for the current screen (spec §21.6), after the hover pre-check of unsure candidates. */
  async checklist(): Promise<ArrivalChecklist> {
    const view = await this.currentView();
    const obs = this.lastObs;
    if (obs) await this.hoverPrecheck(obs);
    const key = this.screenKey(obs ?? { location: view.location, description: view.description });
    this.arrivals.add(key);
    const c = this.ledger.checklist({ id: view.location.screen_id, name: view.location.name, key }, view.description);
    if (!brainSwitches(this.ctx).action_coverage_hints) return c;
    const hint = this.actionCoverage.hint(key, view.description, personaStyle(this.ctx.persona));
    if (!hint) return c;
    this.actsSinceHint.set(key, 0);
    this.count('action_hints');
    return { ...c, hints: [...(c.hints ?? []), hint] };
  }

  /**
   * Hover pre-check (spec §21.4): medium/low-confidence candidates only. Hover, pixel-diff the element's
   * surroundings, and raise the confidence when visible hover feedback appears. Purely visual; one locate each.
   */
  private async hoverPrecheck(obs: LastObservation): Promise<void> {
    const key = this.screenKey(obs);
    const ledger = this.ledger.of(key);
    const unsure = obs.description.elements.filter(
      (e) =>
        e.confidence !== 'high' &&
        e.type !== 'text' &&
        !ledger.hovered.has(e.label.toLowerCase()) &&
        !ledger.tried.has(e.label.toLowerCase()),
    );
    let budget = HOVER_PROBES_PER_SCREEN - [...ledger.hovered].length;
    for (const e of unsure) {
      if (budget-- <= 0 || this.stopRequested) break;
      ledger.hovered.add(e.label.toLowerCase());
      const loc = await this.hands
        .locate(`${e.label} (${e.type.replace('_', ' ')})${e.region ? ` in the ${e.region}` : ''}`)
        .catch(() => null);
      if (!loc) continue;
      await this.hands.parkPointer();
      const before = await this.hands.screenshot();
      await this.hands.hoverAt(loc.center);
      const after = await this.hands.screenshot();
      await this.hands.parkPointer();
      const region = padRect(loc.rect, 48, this.hands.viewport);
      const feedback = classifyChange(pixelDiff(before, after, region)) !== 'none';
      const raised: InteractivityConfidence = feedback ? (e.confidence === 'low' ? 'medium' : 'high') : e.confidence;
      ledger.confidence.set(e.label.toLowerCase(), raised);
      this.sendElementOutcome({
        step_id: this.lastStepId,
        screen_id: obs.location.screen_id,
        observation_id: obs.id,
        element: { label: e.label, type: e.type, region: e.region },
        probe: 'hover',
        outcome: feedback ? 'hover_feedback' : 'no_hover_feedback',
        to_screen_id: null,
        to_observation_id: null,
        confidence_after: raised,
      });
    }
  }

  async recall(area: string | undefined): Promise<McpToolOutput<'recall'>> {
    const empty = { screens: [], flows_tested: [], open_findings: [], claimed_areas: [], vocabulary: this.ctx.vocabulary };
    return this.offlineSafe(
      'memory.recall',
      () => this.link.rpc('memory.recall', { job_id: this.ctx.jobId, ...(area ? { area } : {}) }),
      { ...empty, suggestions: ['Control is unreachable right now; memory is unavailable. Keep exploring and try again later.'] },
      { ...empty, suggestions: ['Control answered with an error; memory is unavailable for this call. Keep exploring.'] },
    );
  }

  /**
   * The last act and its verification for the suspect gate (`lastActVerification` is set by act()); `targetRect`
   * (the acted-on element) is used to crop the symptom check.
   */
  private lastActForGate(): Parameters<typeof runSuspectGate>[0]['lastAct'] {
    const v = this.lastActVerification;
    return v
      ? {
          stepId: v.stepId,
          verification: v.verification,
          targetRect: v.targetRect ?? null,
          before: v.before ?? null,
          ...(v.firstTry ? { firstTry: v.firstTry } : {}),
        }
      : null;
  }

  /**
   * A first visible change later than `slow_response_ms` (docs/findings.md#slow-response): Rover raises the
   * suspect itself, confirmed by measurement (no vision check), once per element and screen in a session. The repro
   * measures it again on a fresh app before anything is filed.
   */
  private raiseSlowResponse(
    stepId: string,
    instruction: string,
    prevObs: LastObservation | null,
    response: ResponseTiming,
    before: { png: Buffer; ref: ImageRef },
    quiet: { png: Buffer; ref: ImageRef } | null,
    changed: { png: Buffer; ref: ImageRef },
  ): void {
    const key = `${this.screenKey(prevObs)}|${instruction.trim().toLowerCase()}`;
    if (this.slowRaised.has(key)) return;
    this.slowRaised.add(key);
    this.count('slow_response_suspects');
    const mask = (s: string) => maskCredentials(s, this.ctx.credentials, 1);
    const what = mask(instruction);
    const ms = response.response_ms ?? 0;
    const screen = prevObs?.location.name ?? null;
    const secs = (n: number) => `${(n / 1000).toFixed(1)} s`;
    const question = `Did the screen take longer than ${response.slow_response_ms} ms to react to "${what}"?`;
    const image = quiet ?? before;
    for (const shot of [before, image, changed]) this.store(shot);
    const timing: FindingTiming = { element: what, screen_name: screen, discovery: response };
    this.journalSuspects.push(`Slow response: ${what}`.slice(0, 120));
    this.link.sendDurable('finding.suspect', {
      suspect: {
        finding_id: newId('finding'),
        project_id: this.ctx.projectId,
        job_id: this.ctx.jobId,
        session_id: this.ctx.sessionId,
        step_id: stepId,
        screen_id: prevObs?.location.screen_id ?? null,
        kind: 'slow_response',
        title: `Slow response: "${what.slice(0, 60)}" took ${secs(ms)}${screen ? ` on ${screen}` : ''}`,
        severity: 'S4',
        timing,
        expected: `The screen reacts within ${secs(response.slow_response_ms)} of "${what}".`,
        actual: `The first visible change came ${ms} ms after the action (checked every ${response.check_ms} ms).`,
        reported_steps: what,
        symptom_check: question,
        evidence: [
          { kind: 'screenshot', image: before.ref, step_id: stepId, caption: 'Before the click' },
          ...(quiet ? [{ kind: 'screenshot' as const, image: quiet.ref, step_id: stepId, caption: 'After the click: no change yet' }] : []),
          { kind: 'screenshot', image: changed.ref, step_id: stepId, caption: `First change after ${ms} ms` },
          { kind: 'step', step_id: stepId, caption: 'Step that led here' },
        ],
        reported_at: nowIso(),
        gate: {
          act: { step_id: stepId, verification: this.lastActVerification!.verification },
          // Confirmed by measurement, not by vision: the answer comes from the pixel checks.
          symptom: {
            question,
            answer: 'yes',
            explanation: `Measured: the first visible change came ${ms} ms after the action (threshold ${response.slow_response_ms} ms, checked every ${response.check_ms} ms). No vision check: slow responses are confirmed by measuring again.`,
            image: image.ref,
          },
        },
      },
    });
  }

  /** The gate's vision answers can quote the screen: mask credential values in them. */
  private maskGate(gate: NonNullable<SuspectReport['gate']>): NonNullable<SuspectReport['gate']> {
    const creds = this.ctx.credentials;
    return {
      ...gate,
      symptom: gate.symptom ? { ...gate.symptom, explanation: maskCredentials(gate.symptom.explanation, creds) } : gate.symptom,
      act: gate.act
        ? { ...gate.act, verification: { ...gate.act.verification, note: maskNullable(gate.act.verification.note, creds) } }
        : gate.act,
    };
  }

  /**
   * The gate's vision check failed (endpoint down): the report still goes to control, with no symptom check, so it is
   * kept (as rejected at the gate, with Retry repro) instead of lost with a tool error.
   */
  private reportUngated(
    a: McpToolInput<'report_suspect'>,
    findingId: string,
    shot: ImageRef,
    error: string,
  ): McpToolOutput<'report_suspect'> {
    const mask = (s: string) => maskCredentials(s, this.ctx.credentials, 1);
    const act = this.lastActVerification;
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
        symptom_kind: a.symptom_kind ?? 'static',
        evidence: [
          { kind: 'screenshot', image: shot, step_id: this.lastStepId, caption: 'Screen when the suspect was reported' },
          { kind: 'step', step_id: this.lastStepId!, caption: 'Step that led here' },
        ],
        reported_at: nowIso(),
        gate: this.maskGate({ act: act ? { step_id: act.stepId, verification: act.verification } : null, symptom: null }),
      },
    });
    return {
      finding_id: findingId,
      status: 'rejected_at_gate',
      possible_duplicate: null,
      message: `Kept for review, but not checked: the symptom check could not run (${this.maskText(error.slice(0, 200))}). Keep exploring.`,
    };
  }

  async reportSuspect(a: McpToolInput<'report_suspect'>): Promise<McpToolOutput<'report_suspect'>> {
    if (!this.lastStepId || !this.lastScreenshot) await this.look();
    const shot = this.lastScreenshot!;
    const findingId = newId('finding');
    const mask = (s: string) => maskCredentials(s, this.ctx.credentials, 1);
    this.journalSuspects.push(mask(a.title).slice(0, 120));
    // Suspect gate (SPEC §22): symptom vision check (full screenshot by default) + the last act's verification.
    let g: Awaited<ReturnType<typeof runSuspectGate>>;
    try {
      g = await runSuspectGate({
        vision: this.vision,
        png: shot.png,
        shot: shot.ref,
        question: mask(a.symptom_check),
        lastAct: this.lastActForGate(),
        decisionOnFull: this.ctx.cost.symptom_decision_on_full,
        visualChecks: this.ctx.cost.ask_clipping_contrast,
        kind: a.symptom_kind ?? 'static',
        history: this.stepHistory,
        screenId: this.lastObs?.location.screen_id ?? this.currentScreen?.id ?? null,
      });
    } catch (e) {
      return this.reportUngated(a, findingId, shot.ref, (e as Error).message);
    }
    // The walk-back moved the trigger to an earlier act: the finding's path ends there, not at the late report.
    const moved = g.triggerStepId && g.triggerStepId !== this.lastStepId ? g.triggerStepId : null;
    const stepId = moved ?? this.lastStepId!;
    this.count('check_calls', g.symptom.calls.length);
    this.count(
      'check_input_tokens',
      g.symptom.calls.reduce((n, c) => n + c.usage.input, 0),
    );
    this.count('check_crops', g.symptom.crops);
    this.count('check_crop_fallbacks', g.symptom.cropFallbacks);
    for (const c of g.symptom.calls) {
      if (c.visual?.clipping) this.count('check_clipping');
      if (c.visual?.low_contrast) this.count('check_low_contrast');
    }
    if (g.symptom.check.image.sha256 !== shot.ref.sha256)
      this.link.putBlob(g.symptom.check.image.sha256, g.symptom.png, g.symptom.check.image.mime);
    const beforeRef = g.symptom.check.before_image;
    if (beforeRef && g.symptom.beforePng) this.link.putBlob(beforeRef.sha256, g.symptom.beforePng, beforeRef.mime);
    // A report right after an ignored first click or an element that didn't react: its evidence explains itself
    // with three frames, and a "no reaction" is its own kind (docs/findings.md#no-reaction).
    const last = this.lastActVerification;
    const reaction = last?.stepId === this.lastStepId ? last.verification.response?.reaction : undefined;
    const timed =
      !moved && (reaction === 'second_click' || reaction === 'none') && last?.firstTry && last.before && last.after ? last : null;
    const kind: FindingKind = timed && reaction === 'none' ? 'no_reaction' : 'bug';
    let evidence: SuspectReport['evidence'] = moved
      ? [
          { kind: 'screenshot', image: g.symptom.check.image, step_id: stepId, caption: 'Screen right after the step that caused it' },
          { kind: 'screenshot', image: shot.ref, step_id: this.lastStepId, caption: 'Screen when the suspect was reported' },
          { kind: 'step', step_id: stepId, caption: 'Step that led here' },
        ]
      : [
          { kind: 'screenshot', image: shot.ref, step_id: this.lastStepId, caption: 'Screen when the suspect was reported' },
          { kind: 'step', step_id: this.lastStepId!, caption: 'Step that led here' },
        ];
    let timing: FindingTiming | null = null;
    if (timed) {
      const r = timed.verification.response!;
      const waited = r.grace_ms > 0 ? `After the click, waited ${r.grace_ms} ms: no change` : 'After the click: no change';
      for (const x of [timed.before!, timed.firstTry!, timed.after!]) this.store(x);
      evidence = [
        { kind: 'screenshot', image: timed.before!.ref, step_id: this.lastStepId, caption: 'Before the click' },
        { kind: 'screenshot', image: timed.firstTry!.ref, step_id: this.lastStepId, caption: waited },
        {
          kind: 'screenshot',
          image: timed.after!.ref,
          step_id: this.lastStepId,
          caption: reaction === 'none' ? 'After the second click: still no change' : 'After the second click',
        },
        { kind: 'step', step_id: this.lastStepId!, caption: 'Step that led here (its screenshot is after the second click)' },
      ];
      timing = { element: mask(timed.instruction ?? ''), screen_name: timed.screenName ?? null, discovery: r };
    }
    this.link.sendDurable('finding.suspect', {
      suspect: {
        finding_id: findingId,
        project_id: this.ctx.projectId,
        job_id: this.ctx.jobId,
        session_id: this.ctx.sessionId,
        step_id: stepId,
        screen_id: this.lastObs?.location.screen_id ?? null,
        ...(kind !== 'bug' ? { kind } : {}),
        title: mask(a.title),
        severity: a.severity,
        ...(timing ? { timing } : {}),
        expected: mask(a.expected),
        actual: mask(a.actual),
        reported_steps: mask(a.steps),
        symptom_check: mask(a.symptom_check),
        symptom_kind: a.symptom_kind ?? 'static',
        evidence,
        reported_at: nowIso(),
        gate: this.maskGate(g.gate),
      },
    });
    const hint = await this.offlineSafe('finding.dedupe_hint', () => this.link.rpc('finding.dedupe_hint', { finding_id: findingId }), {
      possible_duplicate: null,
    });
    if (g.gate.symptom?.answer !== 'yes')
      return {
        finding_id: findingId,
        status: 'rejected_at_gate',
        possible_duplicate: null,
        message:
          g.gate.symptom?.answer === 'unclear'
            ? `Not recorded as a suspect yet: the symptom check couldn't tell (${this.maskText(g.gate.symptom.explanation)}). It is kept for review. If you can make the symptom clearer on screen, report it again.`
            : `Not recorded as a suspect: the screen doesn't show the symptom (${this.maskText(g.gate.symptom?.explanation ?? 'no answer')}). Check your last action really happened, then keep exploring.`,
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
