// Runs one JobAssignment end to end: browser → session host → MCP bridge → brain (continuation loop) → flush.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  type AgentSession,
  boundedMs,
  errorMessage,
  type InfraError,
  type JobAssignment,
  type JobOutcome,
  known,
  MAX_STOP_GRACE_MS,
  MCP_TOOL_NAMES,
  RECORD_TEXT_MAX,
  type UsageRecord,
  unknown,
} from '@roverqa/shared';
import {
  agentHealth,
  appBlank,
  appInstanceOf,
  blankFrameProbe,
  type HealthResult,
  type ReachFn,
  reachApp,
  SignInWatch,
} from './app-reach.js';
import { type FreshStart, freshStart, type ResetFn } from './app-reset.js';
import { claudeEnv } from './brain/claude.js';
import { claudeCliMissingDetail, findClaudeCli } from './brain/find-cli.js';
import { buildSystemPrompt, firstPrompt } from './brain/prompt.js';
import { compactBrief, LEADS_PROMPT, ResetPolicy } from './brain/reset.js';
import { BrainRunner, type BrainRunResult, brainErrorKind } from './brain/runner.js';
import type { StreamEvent } from './brain/stream.js';
import { BrainUsageMeter } from './brain/usage.js';
import { type BrowserPort, closeWithin } from './hands/port.js';
import { type ControlLink, fencedLink } from './host/link.js';
import { brainSwitches, type SessionContext, SessionHost } from './host/session.js';
import { startToolBridge, type ToolBridge } from './mcp/bridge.js';
import { rateLimited, ToolFailures } from './mcp/tool-failures.js';
import { runReproJob } from './repro/index.js';
import { graceElapsed } from './timeouts.js';
import { AGENT_VERSION } from './transport/client.js';
import { newId, nowIso } from './util/ids.js';
import { JobSecrets } from './util/secrets.js';
import { jobUsageScope, usageRecord } from './util/usage.js';
import { isVerifyJob, runVerifyJob } from './verify/index.js';
import type { VisionCaller } from './vision/client.js';
import { infraError, infraOf, unknownFromInfra } from './vision/infra.js';
import { VisionOutageGuard } from './vision/outage.js';

export interface JobRunnerDeps {
  assignment: JobAssignment;
  link: ControlLink;
  agentId: string;
  platform: string;
  appUrl: string;
  claudeBin: string;
  /** How claude starts `roverqa-agent mcp`. */
  mcpCommand: { command: string; args: string[] };
  /** Opens the browser; `vision` is the job's guarded vision caller, for the browser's own calls (deep-locate). */
  makeHands: (vision: VisionCaller) => Promise<BrowserPort>;
  vision: VisionCaller;
  env?: NodeJS.ProcessEnv;
  workDir?: string;
  log?: (msg: string) => void;
  /** How long a browser gets to close (default 10 s); a job never waits longer for it. */
  closeTimeoutMs?: number;
  /** Override the job deadline (minutes from now). */
  maxMinutes?: number | null;
  onHeartbeatState?: (s: { sessionId: string | null; lastStepSeq: number | null; contextTokens: number | null }) => void;
  /** Reset the app (tests inject a fake). Default: POST/GET the reset URL, or run the reset command. */
  resetApp?: ResetFn;
  /** Reach the app at job start (app-reach.ts); unset: no reach check (tests, jobs without an app of their own). */
  reachApp?: ReachFn;
  /**
   * Don't reset the app or reopen the browser between sessions: a repro job's brain attempt, which runs on the
   * attempt's browser right after the repro runner reset the app.
   */
  skipAppReset?: boolean;
}

export interface JobResult {
  /** `blocked`: a model service refused or didn't answer (`infra`), so the job could not go on. Never `completed`. */
  status: 'completed' | 'failed' | 'cancelled' | 'blocked';
  detail: string | null;
  /** Status `blocked`: the refusal. */
  infra?: InfraError | null;
  sessions: number;
  brain: BrainRunResult | null;
  steps: number;
  /** What the brain said in its done() call, if it made one. */
  done?: { outcome: string; summary: string } | null;
}

/** Agent log lines that explain a failure, so they also go to control's log: the container is gone after the job. */
export function forwardsToControl(line: string): boolean {
  return /^(warning|job failed|claude:|control error|control refused)/i.test(line);
}

/**
 * A brain error as a job detail that says what to do next. Auth errors point at the Claude token secret. `steps` is how
 * many steps the job made: after real progress, a brain that kept failing stopped; it did not fail to start.
 */
export function brainErrorDetail(error: string, steps = 0): string {
  // nosemgrep: regex_dos -- constant, bounded \d{9,11}, input sliced to 300 chars
  const said = error.trim().slice(0, 300);
  const kind = brainErrorKind(said);
  if (kind === 'usage_limit') {
    // The CLI writes "Claude AI usage limit reached|<epoch seconds of the reset>".
    const reset = Number(/\|(\d{9,11})\b/.exec(said)?.[1]);
    const when = Number.isFinite(reset) ? ` (resets ${new Date(reset * 1000).toISOString()})` : '';
    return `Claude usage limit reached${when}: the job stopped early, so it is not a full run. Start it again after the reset.`;
  }
  if (kind === 'rate_limit')
    return `Claude rate limit or overload: the job stopped early, so it is not a full run (claude said: "${said}"). Start it again later.`;
  if (kind === 'auth' || /oauth/i.test(said))
    return `Claude token missing or invalid (claude said: "${said}"). Create one with \`claude setup-token\`, save it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN, then start the run again.`;
  if (steps > 0)
    return `the brain stopped after ${steps} step${steps === 1 ? '' : 's'}: claude failed 3 times in a row (claude said: "${said}")`;
  return `the brain made no move (claude said: "${said}")`;
}

/**
 * A brain error as a typed refusal (docs/reference/infra-errors.md), or null when it is none (a crash, a bad answer).
 * A usage limit is a budget refusal with its reset time; an auth error, a missing or invalid token; a rate limit or an
 * overload, a rate limit.
 */
export function brainInfra(error: string, model: string | null): InfraError | null {
  const said = error.trim().slice(0, 300);
  const kind = brainErrorKind(said);
  const src = { service: 'brain', endpoint: model } as const;
  if (kind === 'usage_limit') {
    // nosemgrep: regex_dos -- constant, bounded \d{9,11}, input sliced to 300 chars
    const reset = Number(/\|(\d{9,11})\b/.exec(said)?.[1]);
    return { ...infraError(src, 'budget', said), retry_at: Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : null };
  }
  if (kind === 'auth' || /oauth/i.test(said)) return infraError(src, 'auth', said, /\b401\b/.test(said) ? 401 : null);
  if (kind === 'rate_limit') return infraError(src, 'rate_limit', said, /\b429\b/.test(said) ? 429 : null);
  return null;
}

/**
 * How a job ended, as records say it (docs/reference/engine-contract.md). A job a service stopped is blocked with that
 * service as the reason; a mission the agent ended itself without finishing gave up, in the agent's own words.
 */
export function jobOutcome(r: Pick<JobResult, 'status' | 'detail' | 'infra' | 'done'>): JobOutcome {
  const said = (text: string | null | undefined, or: string) => (text?.trim() || or).slice(0, RECORD_TEXT_MAX);
  if (r.status === 'blocked')
    return {
      type: 'blocked',
      // A blocked job without a typed refusal: nobody kept track of what stopped it.
      reason: r.infra ? unknownFromInfra(r.infra, r.detail ?? undefined) : unknown('not_tracked', r.detail ?? undefined),
    };
  if (r.status === 'failed') return { type: 'failed', error: said(r.detail, 'the job failed') };
  if (r.status === 'cancelled') return { type: 'cancelled' };
  if (r.done && r.done.outcome !== 'completed') return { type: 'gave_up', said: said(r.done.summary, r.done.outcome) };
  return { type: 'completed' };
}

/** Deadline from the job's mode (SPEC §8): mission timeout or discovery duration. */
export function jobDeadline(a: JobAssignment, start: Date, maxMinutes: number | null = null): Date | null {
  let minutes: number | null = null;
  const mode = a.job.mode;
  if (mode?.kind === 'mission') minutes = mode.timeout_minutes;
  else if (mode?.kind === 'discovery' && mode.end.kind !== 'manual') minutes = mode.end.minutes;
  // Only a positive cap counts: NaN would make an Invalid Date, which no clock ever reaches.
  if (maxMinutes != null && Number.isFinite(maxMinutes) && maxMinutes > 0)
    minutes = minutes == null ? maxMinutes : Math.min(minutes, maxMinutes);
  return minutes == null ? null : new Date(start.getTime() + minutes * 60_000);
}

interface JobSetup {
  work: string;
  brainCwd: string;
  mcpConfigPath: string;
  bridge: ToolBridge;
}

export class JobRunner {
  private host: SessionHost | null = null;
  private brain: BrainRunner | null = null;
  private stopped = false;
  /** The brain runners of a repro job's attempts: a stop reaches them too. */
  private readonly inner = new Set<JobRunner>();
  /** Resolves with the grace (ms) once a stop's grace period is over. */
  private graceOver: (graceMs: number) => void = () => {};
  private readonly afterGrace = new Promise<number>((r) => {
    this.graceOver = r;
  });
  private contextTokens: number | null = null;
  readonly jobId: string;
  /**
   * Set when a stop had to end the job while its repro was still running (a hung browser or brain call): settles once
   * that run has let go. Until then the agent takes no new job (agent.ts). Null when nothing was left behind.
   */
  abandoned: Promise<void> | null = null;

  /** Every vision call of the job (Rover's own and the browser's), counted: an outage ends the job with the reason. */
  private readonly vision: VisionOutageGuard;

  constructor(private readonly d: JobRunnerDeps) {
    // A repro's brain attempt is handed the repro job's guard: it counts on, and an outage stops the outer job.
    this.vision = VisionOutageGuard.once(d.vision, (reason, infra) => {
      if (!this.failure) this.blockedBy = infra;
      this.failure ??= reason;
      this.log(`job ends: ${reason}`);
      this.stop(d.assignment.timeouts.stop_grace_ms);
    });
    this.jobId = d.assignment.job.id;
  }

  /** Set when the job is ended from inside (a vision refusal or outage): the job ends with this detail. */
  private failure: string | null = null;
  /** The refusal behind `failure`: the job ends `blocked` with it instead of `failed`. */
  private blockedBy: InfraError | null = null;
  /** Warnings for control's log, with this job's id; rate-limited so a failing loop can't flood control. */
  private readonly toControl = rateLimited((line) => this.d.link.sendLog?.('warn', line, this.jobId));

  private log(m: string): void {
    this.d.log?.(m);
    // Lines that explain a failure also go to control: the container, and its stderr, are gone after the job.
    if (forwardsToControl(m)) this.toControl(m);
  }

  get currentHost(): SessionHost | null {
    return this.host;
  }

  /** Graceful stop: tools refuse new work, the brain ends its turn; hard kill after the grace period. */
  stop(graceMs: number): void {
    const grace = boundedMs(graceMs, 0, MAX_STOP_GRACE_MS);
    this.stopped = true;
    this.host?.requestStop();
    for (const r of this.inner) r.stop(grace);
    const t = setTimeout(() => {
      this.brain?.kill();
      this.graceOver(grace);
    }, grace);
    t.unref?.();
  }

  /** How a job that ran to its end ends: blocked by a refusal, failed, cancelled or completed, and why. */
  private ending(brain: BrainRunResult | null, steps: number): Pick<JobResult, 'status' | 'detail'> & { infra: InfraError | null } {
    const a = this.d.assignment;
    const end = brain?.endReason;
    const model = a.persona.brain_model ?? a.brain.model;
    const ended = (infra: InfraError | null, detail: string) => ({
      status: infra ? ('blocked' as const) : ('failed' as const),
      detail,
      infra,
    });
    if (this.failure) return ended(this.blockedBy, this.failure);
    if (this.stopped || end === 'stopped') return { status: 'cancelled', detail: 'stopped', infra: null };
    if (end === 'error')
      return ended(
        brain?.error ? brainInfra(brain.error, model) : null,
        brain?.error ? brainErrorDetail(brain.error, steps) : 'brain failed',
      );
    // claude answered every turn with an error and never called a tool (no token: "Not logged in"). Not a finished
    // exploration: end the job and say why, instead of reporting it completed with nothing done.
    if (steps === 0 && brain?.toolCalls === 0 && brain.error) return ended(brainInfra(brain.error, model), brainErrorDetail(brain.error));
    const done = this.host?.doneResult;
    return { status: 'completed', detail: done ? `${done.outcome}: ${done.summary}` : (end ?? null), infra: null };
  }

  /** The job's last word: how it ended. A repro attempt's brain runner ends no job, so it says nothing. */
  private end(r: JobResult): JobResult {
    if (!this.d.skipAppReset) this.d.link.sendDurable('job.outcome', { job_id: this.jobId, outcome: jobOutcome(r) });
    return r;
  }

  /** One health check of the job's app instance, as the agent made it. */
  private health(check: 'reachable' | 'start_screen', result: HealthResult): void {
    const health = agentHealth(appInstanceOf(this.d.assignment.app, this.d.appUrl), check, result);
    this.d.link.sendDurable('app.health', { job_id: this.jobId, health });
  }

  /** Reach the app at job start. Nothing answers: reported unhealthy, and the job ends blocked (app-reach.ts). */
  private async reach(): Promise<void> {
    if (!this.d.reachApp) return;
    try {
      const reached = await reachApp(this.d.appUrl, this.d.reachApp);
      this.health('reachable', reached ? known('healthy', 1, 'reach') : unknown('not_read', 'the app URL could not be loaded'));
    } catch (e) {
      this.health('reachable', known('unhealthy', 1, 'reach'));
      throw e;
    }
  }

  /**
   * The blank-frame probe (app-reach.ts), before any step is made on what the app shows: `when` says after what. A
   * blank frame: reported unhealthy, and the job ends blocked. A repro attempt's brain runner starts mid-attempt: no probe.
   */
  private async probe(hands: BrowserPort, when: string): Promise<void> {
    if (this.d.skipAppReset) return;
    const result = await blankFrameProbe(() => hands.screenshot(), this.d.assignment.timeouts.settle_ms);
    this.health('start_screen', result);
    if (result.known && result.value === 'unhealthy') throw appBlank(this.d.appUrl, when);
  }

  /**
   * The session's view of the job. After a sign-in the app is probed again: a blank frame ends the job like a service
   * that is out, and the session takes no further step.
   */
  private sessionContext(sessionId: string, hands: BrowserPort): SessionContext {
    const a = this.d.assignment;
    const signIn = new SignInWatch();
    return {
      ...sessionContextOf(a, sessionId, this.d.agentId, (m) => this.log(m)),
      appInstance: appInstanceOf(a.app, this.d.appUrl),
      afterAct: async (credential) => {
        if (!signIn.ended(credential) || this.failure) return;
        await this.probe(hands, 'after the sign-in').catch((e: unknown) => {
          this.blockedBy = infraOf(e);
          this.failure = errorMessage(e);
          this.log(`job ends: ${this.failure}`);
          this.stop(a.timeouts.stop_grace_ms);
        });
      },
    };
  }

  /** A new browser on the app, checked before the session starts on it. */
  private async open(): Promise<BrowserPort> {
    const hands = await this.d.makeHands(this.vision);
    try {
      await this.probe(hands, 'at the start');
    } catch (e) {
      await closeWithin(hands, this.d.closeTimeoutMs, (m) => this.log(m));
      throw e;
    }
    return hands;
  }

  /** A repro attempt's brain runner: stopped with this job, and forgotten when it ends. */
  private adopt(r: JobRunner): () => void {
    this.inner.add(r);
    return () => this.inner.delete(r);
  }

  /**
   * A replay job (repro, verification) behind a fence: once the job has ended here, a late frame is dropped. A hung
   * browser or brain call never returns: after the stop grace the job ends here, failed, with the reason.
   */
  private async fenced(what: string, run: (link: ControlLink) => Promise<JobResult>): Promise<JobResult> {
    const a = this.d.assignment;
    const { link } = this.d;
    const fence = fencedLink(link, (m) => this.log(m));
    let finished = false;
    const job = run(fence.link).finally(() => {
      finished = true;
    });
    const hard = this.afterGrace.then((graceMs): JobResult | null => {
      if (finished) return null;
      fence.shut();
      this.abandoned = job.then(
        () => {},
        () => {},
      );
      const detail = `stopped, but the ${what} did not stop within ${graceMs / 1000} s (a browser or brain call hung); the job ends here`;
      this.log(`job failed: ${detail}`);
      link.sendDurable('job.status', { job_id: a.job.id, status: 'failed', detail });
      return { status: 'failed', detail, sessions: 0, brain: null, steps: 0 };
    });
    const first = await Promise.race([job, hard]);
    return first ?? job;
  }

  async run(): Promise<JobResult> {
    const a = this.d.assignment;
    const { link } = this.d;
    const env = this.d.env ?? process.env;
    // A verification job replays an engine's plan with the hands alone: no brain, so no Claude CLI needed.
    if (isVerifyJob(a))
      return this.end(
        await this.fenced('verification', (l) => runVerifyJob({ ...this.d, vision: this.vision, link: l }, () => this.stopped)),
      );
    // The agent image does not include the Claude CLI: without it, end the job now with the fix, before a browser
    // opens or the app resets. Every other kind of job needs it (the brain of an exploration, a repro's brain-guided
    // attempt, a repro analysis). Control shows the same reason on Settings → Health.
    if (!findClaudeCli(this.d.claudeBin, env)) {
      const detail = claudeCliMissingDetail(this.d.claudeBin);
      this.log(`job failed: ${detail}`);
      link.sendDurable('job.status', { job_id: a.job.id, status: 'failed', detail });
      return this.end({ status: 'failed', detail, sessions: 0, brain: null, steps: 0 });
    }
    if (a.job.kind === 'repro' || a.repro) {
      const repro = (l: ControlLink) =>
        runReproJob(
          { ...this.d, vision: this.vision, link: l },
          () => this.stopped,
          (r) => this.adopt(r),
        );
      return this.end(await this.fenced('repro', repro));
    }
    link.sendDurable('job.accepted', { job_id: a.job.id });
    link.sendDurable('job.status', { job_id: a.job.id, status: 'starting', detail: null });

    const failures = new ToolFailures({ report: this.toControl, ending: () => this.vision.down });
    let setup: JobSetup;
    try {
      setup = await this.setUp(failures);
    } catch (e) {
      // A full disk, a bad temp dir or a bridge that can't listen: the job never starts, so say why and end it here.
      const detail = `job setup failed: ${errorMessage(e)}`.slice(0, 500);
      this.log(detail);
      link.sendDurable('job.status', { job_id: a.job.id, status: 'failed', detail });
      return this.end({ status: 'failed', detail, sessions: 0, brain: null, steps: 0 });
    }
    const { work, brainCwd, mcpConfigPath, bridge } = setup;

    let hands: BrowserPort | null = null;
    let sessions = 0;
    let brainResult: BrainRunResult | null = null;
    let steps = 0;
    let status: JobResult['status'] = 'completed';
    let detail: string | null = null;
    let infra: InfraError | null = null;
    const start = new Date();
    const deadline = jobDeadline(a, start, this.d.maxMinutes ?? null);
    try {
      let handover: string | null = a.briefing.handover_summary;
      for (;;) {
        sessions++;
        // Every session starts on a fresh app in a new browser (signed out): reset, then open the browser.
        let fresh: FreshStart | null = null;
        if (!this.d.skipAppReset) {
          // Nothing answers at the app: the job ends blocked with a typed app error, not as a failed exploration.
          if (sessions === 1) await this.reach();
          if (hands) {
            await closeWithin(hands, this.d.closeTimeoutMs, (m) => this.log(m));
            hands = null;
          }
          fresh = await freshStart(a.app, this.d.resetApp);
          if (!fresh.fresh) this.log('warning: no app reset configured; the session starts on the app as it is');
        }
        hands ??= await this.open();
        if (sessions === 1) link.sendDurable('job.status', { job_id: a.job.id, status: 'running', detail: null });
        const r = await this.runSession(sessions, hands, handover, deadline, mcpConfigPath, brainCwd, env, fresh);
        brainResult = r.brain;
        steps += r.steps;
        if (r.brain.endReason !== 'context_cutoff' || this.stopped) break;
        handover = r.brain.lastText;
      }
      ({ status, detail, infra } = this.ending(brainResult, steps));
    } catch (e) {
      infra = infraOf(e);
      status = infra ? 'blocked' : 'failed';
      detail = errorMessage(e).slice(0, 500);
      this.log(`job failed: ${detail}`);
    } finally {
      // A brain killed at the deadline may leave a tool call running: let it finish before the browser closes.
      this.host?.requestStop();
      await Promise.race([this.host?.idle(), graceElapsed(a.timeouts.stop_grace_ms)]);
      if (hands) this.log(`vision stats: ${JSON.stringify(hands.stats())}`);
      if (hands) await closeWithin(hands, this.d.closeTimeoutMs, (m) => this.log(m));
      await bridge.close();
      if (!this.d.workDir) rmSync(work, { recursive: true, force: true });
    }
    link.sendDurable('job.status', { job_id: a.job.id, status, detail, ...(infra ? { infra_error: infra } : {}) });
    const doneCall = this.host?.doneResult;
    return this.end({
      status,
      detail,
      ...(infra ? { infra } : {}),
      sessions,
      brain: brainResult,
      steps,
      done: doneCall ? { outcome: doneCall.outcome, summary: doneCall.summary } : null,
    });
  }

  /** The job's work dir, the tool bridge and the MCP config for claude. Cleans up what it made when a step fails. */
  private async setUp(failures: ToolFailures): Promise<JobSetup> {
    const work = this.d.workDir ?? mkdtempSync(path.join(tmpdir(), 'roverqa-job-'));
    let bridge: ToolBridge | null = null;
    try {
      const brainCwd = path.join(work, 'brain-cwd');
      mkdirSync(brainCwd, { recursive: true });
      bridge = await startToolBridge(
        () => this.host,
        (m) => this.log(m),
        failures,
      );
      const mcpConfigPath = path.join(work, 'mcp.json');
      writeFileSync(
        mcpConfigPath,
        JSON.stringify({
          mcpServers: {
            rover: {
              type: 'stdio',
              command: this.d.mcpCommand.command,
              args: this.d.mcpCommand.args,
              env: { ROVERQA_BRIDGE_URL: bridge.url, ROVERQA_BRIDGE_TOKEN: bridge.token },
            },
          },
        }),
      );
      return { work, brainCwd, mcpConfigPath, bridge };
    } catch (e) {
      await bridge?.close().catch(() => {});
      if (!this.d.workDir) rmSync(work, { recursive: true, force: true });
      throw e;
    }
  }

  private async runSession(
    index: number,
    hands: BrowserPort,
    handover: string | null,
    deadline: Date | null,
    mcpConfigPath: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    fresh: FreshStart | null,
  ): Promise<{ brain: BrainRunResult; steps: number }> {
    const a = this.d.assignment;
    const { link } = this.d;
    const sessionId = newId('session');
    const brainModel = a.persona.brain_model ?? a.brain.model;
    const session: AgentSession = {
      id: sessionId,
      job_id: a.job.id,
      agent_id: this.d.agentId,
      index,
      claude_session_id: null,
      environment: {
        build_id: a.pinning.build_id,
        data_seed: a.pinning.data_seed,
        fresh_app: fresh ? fresh.fresh : index === 1,
        app_clock: a.pinning.frozen_clock,
        viewport: a.persona.viewport,
        locale: a.persona.locale,
        timezone: a.persona.timezone,
        platform: this.d.platform,
        vision_model: a.vision.insight.model,
        vision_family: a.vision.insight.family,
        brain_model: brainModel,
        roverqa_version: AGENT_VERSION,
      },
      started_at: nowIso(),
      ended_at: null,
      end_reason: null,
      continuations: 0,
      peak_context_tokens: 0,
      ...(fresh ? { started_fresh: fresh.fresh, app_reset_at: fresh.at, app_instance_id: fresh.instanceId } : {}),
    };
    link.sendDurable('session.started', { session });

    this.host = new SessionHost(this.sessionContext(sessionId, hands), hands, this.vision, link);
    if (this.stopped) this.host.requestStop();
    const host = this.host;
    const briefing = { ...a.briefing, handover_summary: handover };
    // This job's own value; the Claude token goes to the claude child's env, nowhere else.
    const oauth = new JobSecrets(a.secrets, env).resolve(a.brain.oauth_token_ref);

    // claude reports total_cost_usd cumulatively for the whole (resumed) session; usage tokens are per part.
    const costSoFar = new Map<string, number>();
    // A part killed at the deadline (or stopped) sends no `result`: its per-message usage is recorded instead.
    const meter = new BrainUsageMeter();
    const brainRecord = (
      usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
      model: string | null,
      durationMs: number,
      cost: number | null,
    ): UsageRecord =>
      usageRecord(jobUsageScope(a, this.d.agentId, sessionId), {
        source: 'brain',
        purpose: 'brain_turn',
        model: model ?? brainModel,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        ms: durationMs,
        costUsd: cost,
      });
    const flushUsage = () => {
      const p = meter.flush();
      if (p) link.sendDurable('usage', { records: [brainRecord(p.usage, p.model, 0, null)] });
    };
    const onEvent = (e: StreamEvent) => {
      if (e.kind === 'text') host.setBrainThought(e.text);
      // A new part while the last one sent no result: that one was cut off, record what it spent.
      if (e.kind === 'init') flushUsage();
      if (e.kind === 'message_usage') {
        this.contextTokens = e.context;
        meter.onMessage(e.usage, e.model);
      }
      if (e.kind === 'result') {
        meter.onResult();
        let cost = e.costUsd;
        if (cost !== null && e.sessionId) {
          const prev = costSoFar.get(e.sessionId) ?? 0;
          costSoFar.set(e.sessionId, Math.max(prev, cost));
          cost = Math.max(0, cost - prev);
        }
        link.sendDurable('usage', { records: [brainRecord(e.usage, e.model, e.durationMs, cost)] });
      }
      if (e.kind === 'rate_limit' && (e.sevenDayPct !== null || e.fiveHourPct !== null)) {
        link.sendDurable('account_limits', {
          sample: {
            id: newId('limitSample'),
            at: nowIso(),
            source: 'stream_rate_limit_event',
            five_hour_pct: e.fiveHourPct,
            seven_day_pct: e.sevenDayPct,
            five_hour_resets_at: e.fiveHourResetsAt,
            seven_day_resets_at: e.sevenDayResetsAt,
          },
        });
      }
      if (e.kind === 'init' && e.memoryPaths)
        this.log(`warning: claude reports memory paths ${JSON.stringify(e.memoryPaths)}; Claude Code memory should be off`);
      this.d.onHeartbeatState?.({ sessionId, lastStepSeq: host.lastStepSeq || null, contextTokens: this.contextTokens });
    };

    const resetCfg = brainSwitches({ brain: a.brain }).context_reset;
    const resetPolicy = resetCfg.enabled ? new ResetPolicy(resetCfg) : null;
    this.brain = new BrainRunner({
      claudeBin: this.d.claudeBin,
      model: brainModel,
      systemPrompt: buildSystemPrompt(a.persona, briefing, deadline),
      firstPrompt: handover ? continuePrompt(fresh?.fresh ?? false) : firstPrompt(briefing),
      continuation: a.brain.continuation,
      cutoffTokens: a.brain.session_cutoff_tokens,
      mcpConfigPath,
      allowedTools: MCP_TOOL_NAMES.map((n) => `mcp__rover__${n}`),
      cwd,
      env: claudeEnv(env, {
        // Tool calls can take minutes (Midscene re-planning); don't let the CLI time them out.
        MCP_TOOL_TIMEOUT: String(a.timeouts.act_ms * 4 + 60_000),
        MCP_TIMEOUT: '120000',
        ...(oauth ? { CLAUDE_CODE_OAUTH_TOKEN: oauth } : {}),
      }),
      deadline,
      isDone: () => host.doneResult !== null,
      isStopped: () => this.stopped,
      onEvent,
      onStderr: (l) => this.log(`claude: ${l}`),
      ...(resetPolicy
        ? {
            contextReset: {
              shouldReset: () => resetPolicy.shouldReset(host.lastStepSeq, host.currentArea),
              leadsPrompt: LEADS_PROMPT,
              brief: (leads: string | null) => compactBrief(host.journal(), leads),
              onReset: () => {
                host.count('brain_resets');
                this.log(`brain context reset at step ${host.lastStepSeq} (area ${host.currentArea ?? 'unknown'})`);
              },
            },
          }
        : {}),
    });
    const brain = await this.brain.run();
    flushUsage();
    const endReason: AgentSession['end_reason'] =
      brain.endReason === 'context_cutoff'
        ? 'context_cutoff'
        : brain.endReason === 'stopped'
          ? 'stopped'
          : brain.endReason === 'error'
            ? 'crashed'
            : 'job_end';
    link.sendDurable('session.ended', {
      session_id: sessionId,
      ended_at: nowIso(),
      end_reason: endReason,
      continuations: brain.continuations,
      peak_context_tokens: brain.peakContextTokens,
    });
    this.log(
      `session ${index} ended: ${brain.endReason}, ${brain.parts} parts, ${brain.toolCalls} tool calls, ${host.lastStepSeq} steps, peak context ${brain.peakContextTokens}` +
        // Without tool calls the log is otherwise silent on why: say what claude answered.
        (brain.toolCalls === 0 && (brain.error || brain.lastText) ? `; claude: ${(brain.error ?? brain.lastText)!.slice(0, 300)}` : ''),
    );
    return { brain, steps: host.lastStepSeq };
  }
}

/** First prompt of a continuation session. A fresh session starts on a reset app in a new browser, signed out. */
export function continuePrompt(fresh: boolean): string {
  return fresh
    ? 'Continue from where the previous session stopped. This session starts on a fresh app in a new browser: the app was reset to its starting data and you are signed out. Sign in again if needed, go back to the areas still open, and keep exploring. Start with look().'
    : 'Continue exploring from where the previous session stopped. Start with look().';
}

/** The session host's view of the job: ids, the project's name (screen keys), credentials and switches. */
function sessionContextOf(a: JobAssignment, sessionId: string, agentId: string | null, log: (m: string) => void): SessionContext {
  return {
    projectId: a.job.project_id,
    projectName: a.briefing.project_name,
    runId: a.job.run_id,
    jobId: a.job.id,
    sessionId,
    agentId,
    personaId: a.persona.id,
    buildId: a.pinning.build_id,
    visionEndpointId: a.vision.insight.id,
    visionModel: a.vision.insight.model,
    credentials: a.credentials,
    vocabulary: a.briefing.vocabulary,
    mode: a.briefing.mode,
    missionGoal: a.briefing.mission_goal,
    cost: a.vision.cost,
    timeouts: a.timeouts,
    brain: a.brain,
    persona: { name: a.persona.name, system_prompt: a.persona.system_prompt, hints: a.persona.hints },
    log,
  };
}
