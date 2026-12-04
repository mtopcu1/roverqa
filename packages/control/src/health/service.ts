// Runs the health checks: all of them every 60 s (start()) and on demand (POST /health/run), keeps the latest
// result per check and publishes `health.updated` to the live feed.

import type { HealthCheck, HealthReport, HealthStatus, HealthSummary, Job, Logger, VisionEndpoint } from '@roverqa/shared';
import { appHealthKey, errorMessage } from '@roverqa/shared';
import { secretName } from '../credentials/refs.js';
import type { EngineCheck } from '../engine/client.js';
import type { EventBus } from '../events.js';
import { checkQueue, type QueueHolds } from '../runs/queue-hold.js';
import type { RawStore } from '../store/raw.js';
import { one, upsert } from '../store/rows.js';
import { notFound } from '../util/errors.js';
import { newId } from '../util/ids.js';
import { type AppEntry, type AppHealthBook, appEntries, appLabel, projectApps } from './app-health.js';
import {
  type BrainTokenCache,
  type CheckDeps,
  type CheckResult,
  checkAgents,
  checkBrainToken,
  checkControl,
  checkEmbedder,
  checkGitHub,
  checkHosts,
  checkVision,
  RANK,
  SETUP_TOKEN_FIX,
  type VisionFacts,
  type VisionPaidProbe,
} from './checks.js';
import { checkCapabilities, checkContract, checkEngine, checkPerception, type EngineCheckDeps } from './checks-engine.js';
import { checkApp, checkTarget } from './checks-target.js';
import { checkWarmPool, hasWarmPoolRow, type WarmPoolDeps } from './checks-warm.js';
import type { InstanceFailure, InstanceHealth } from './instances.js';

/** What the health checks read: every check's deps, the engine row's included. */
export type HealthDeps = CheckDeps &
  EngineCheckDeps &
  WarmPoolDeps & {
    /** Runs whose queue is held after a budget or auth refusal: the Queue row (runs/queue-hold.ts). */
    holds?: Pick<QueueHolds, 'held'>;
    /** What the hosts and agents report about the target apps (app-health.ts); without it every app row says nobody checked. */
    apps?: AppHealthBook;
    /** The health of app instances (instances.ts): the unhealthy ones show on their app's row. */
    instances?: Pick<InstanceHealth, 'list' | 'hostReport' | 'onFailure'>;
  };

/** A target app row's **Test** waits this long for the hosts' answers. */
export const APP_CHECK_WAIT_MS = 12_000;

/**
 * What the paid vision calls depend on: a change runs them again. The key itself is not part of it, nor anything
 * derived from it; a write to the referenced secret drops the cached probe instead (HealthService.secretWritten).
 */
export function visionProbeKey(ep: VisionEndpoint): string {
  return JSON.stringify([ep.base_url, ep.model, ep.api_key_ref]);
}

export const HEALTH_INTERVAL_MS = 60_000;
/** Periodic runs validate the Claude token at most this often; an on-demand run at most every 10 minutes. */
const BRAIN_CACHE_PERIODIC_MS = 3600_000;
/**
 * How an agent words a job that failed because claude refused the token (agent `brainErrorDetail`). Control can't
 * validate the token itself in the shipped image (no claude CLI), so a job failing this way is the signal.
 */
export const BRAIN_AUTH_FAILURE = /^Claude token missing or invalid\b/;
/** How an agent words a job stopped by the plan's usage limit or by a rate limit / overload (agent `brainErrorDetail`). */
const BRAIN_USAGE_LIMIT = /^Claude usage limit reached\b/;
const BRAIN_RATE_LIMIT = /^Claude rate limit or overload\b/;
/**
 * The reset time in a usage-limit detail (`… (resets 2026-11-25T14:00:00.000Z) …`), or NaN. The detail comes from an
 * agent, so the timestamp is bounded: an unbounded `[^)]+` rescans the rest of the text from every `(resets (`, which is
 * quadratic on a long detail without a closing parenthesis.
 */
export function usageLimitResetAt(detail: string): number {
  return Date.parse(/\(resets ([^()]{1,40})\)/.exec(detail)?.[1] ?? '');
}
/** A usage limit without a reset time, and a rate limit or overload, show on the row this long. */
const BRAIN_LIMIT_SHOW_MS = 60 * 60_000;
const BRAIN_OVERLOAD_SHOW_MS = 15 * 60_000;
const BRAIN_LIMIT_FIX =
  'Start the run again after the reset. To stop new jobs before the limit, lower the caps in Settings → Limits & usage caps.';

/** An agent ended a job because it has no Claude CLI (agent `claudeCliMissingDetail` in brain/find-cli.ts). */
const CLAUDE_CLI_MISSING = /^Claude CLI not found\b/;
const CLAUDE_CLI_FIX =
  'Add the Claude CLI to the agent image (docs/quickstart.md#add-the-claude-cli-to-the-agent-image), or set ROVERQA_CLAUDE_BIN on the agent to its path; then start the run again.';

interface CliMissing {
  detail: string;
  jobId: string;
  at: string;
}

interface BrainFailure {
  detail: string;
  jobId: string;
  at: string;
  /** The token's secret reference when the job failed: a write to that secret, or another reference, clears it. */
  tokenRef: string;
  /** auth: the row fails until a step or a new token. limit: it warns until `until`, a step or a new token. */
  kind: 'auth' | 'limit';
  until: number | null;
}
const BRAIN_CACHE_ON_DEMAND_MS = 10 * 60_000;
/**
 * The vision check's paid calls (a chat call and an image locate) run on demand, when the endpoint changes, and
 * otherwise at most this often; `GET /models` runs every time. A job that used the endpoint since stands in for them.
 */
export const VISION_PAID_PERIODIC_MS = 3600_000;
/** After a paid probe that wasn't ok, periodic runs try again after this long. */
const VISION_PAID_RETRY_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 90_000;

interface CheckDef {
  id: string;
  kind: HealthCheck['kind'];
  name: string;
  run: (onDemand: boolean) => Promise<CheckResult> | CheckResult;
}

export class HealthService {
  private results = new Map<string, HealthCheck>();
  private brainCache: BrainTokenCache | null = null;
  private inflight: Promise<HealthReport> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private lastRunAt: string | null = null;
  private brainFailure: BrainFailure | null = null;
  /** The last job that failed for want of the Claude CLI: shown on the Agents row until an agent makes a step. */
  private cliMissing: CliMissing | null = null;
  /** Last status and detail logged per check: the log gets a line when a row changes, not on every run. */
  private logged = new Map<string, { status: HealthStatus; detail: string }>();
  /** What the last vision check of each endpoint measured (Settings → Vision **Test**). */
  private visionFacts = new Map<string, { facts: VisionFacts; active: number }>();
  /** The last paid vision probe per endpoint, with the endpoint config it ran against. */
  private visionPaid = new Map<string, { config: string; keyRef: string; probe: VisionPaidProbe }>();

  constructor(
    private d: HealthDeps,
    private store: RawStore,
    private bus: EventBus,
    private log: Logger = () => {},
  ) {
    d.secrets.onWrite = (name) => this.secretWritten(name);
    if (d.apps) d.apps.onChange = (keys) => this.appsReported(keys);
    if (d.apps && d.instances) d.apps.keep = (results) => d.instances?.hostReport(results);
    // An instance failed a check (the agent's, or the engine's start-screen answer): the app's row shows it.
    if (d.instances) d.instances.onFailure = (job, f) => this.noteAppFailure(job, f);
    // Jobs report what the brain saw: an auth failure turns the Claude token row red, a step clears it.
    bus.tap((_, e) => {
      const ended = e.type === 'job.updated' && (e.job.status === 'failed' || e.job.status === 'blocked');
      const outcome = ended ? (e.job.outcome_summary ?? '') : '';
      if (e.type === 'job.updated' && BRAIN_AUTH_FAILURE.test(outcome)) this.noteBrainFailure(outcome, e.job.id);
      else if (e.type === 'job.updated' && (BRAIN_USAGE_LIMIT.test(outcome) || BRAIN_RATE_LIMIT.test(outcome)))
        this.noteBrainLimit(outcome, e.job.id);
      else if (e.type === 'job.updated' && e.job.status === 'failed' && CLAUDE_CLI_MISSING.test(e.job.outcome_summary ?? ''))
        this.noteCliMissing(e.job.outcome_summary!, e.job.id);
      else if (e.type === 'step.created') {
        if (this.brainFailure) this.clearBrainFailure();
        if (this.cliMissing) this.clearCliMissing();
      }
    });
  }

  /** Reports about these apps came in: their rows follow at once. */
  private appsReported(keys: string[]): void {
    const defs = this.defs().filter((x) => keys.some((k) => x.id === `target:${k}`));
    if (!defs.length) return;
    void Promise.all(defs.map((def) => this.runDef(def, false)))
      .then(() => this.publish())
      .catch((e) => this.log('warn', 'target app rows failed to update', { error: errorMessage(e) }));
  }

  /** The app instance of a job failed a check (health/instances.ts, the one place that decides it): the app's row shows it. */
  private noteAppFailure(job: Job, f: InstanceFailure): void {
    let key: string;
    try {
      const p = this.store.project(job.project_id);
      key = appHealthKey(p.target.app_mode, job.app_instance?.url ?? projectApps(p)[0]?.url ?? '');
    } catch {
      return;
    }
    const agent = job.agent_id ? one<{ name: string }>(this.d.db, 'SELECT name FROM agents WHERE id = ?', job.agent_id) : undefined;
    this.d.apps?.agentFailure(key, {
      name: agent?.name ?? null,
      jobId: job.id,
      detail: f.detail.slice(0, 300),
      at: f.at,
    });
    this.log('warn', 'Target app: the app instance of a job failed a check; its health row now shows it', {
      job_id: job.id,
      app: key,
    });
  }

  /** The facts one app's row reads; a **Test** asks the hosts first. */
  private async appFacts(app: AppEntry, onDemand: boolean) {
    const book = this.d.apps;
    if (book && onDemand) await book.checkNow([app.key], APP_CHECK_WAIT_MS);
    return {
      app,
      fresh: book?.fresh(app.key) ?? [],
      last: book?.reports(app.key)[0] ?? null,
      agent: book?.agentFailureOf(app.key) ?? null,
      watchers: book?.link?.watchers() ?? 0,
      unhealthy: (this.d.instances?.list() ?? []).filter(
        (u) => app.projects.some((p) => p.project_id === u.project_id) && u.url === app.url,
      ),
    };
  }

  private tokenRef(): string {
    return this.d.settings.get().brain.oauth_token_ref;
  }

  private brainFailureResult(f: BrainFailure): CheckResult {
    if (f.kind === 'limit')
      return {
        status: 'warn',
        detail: `job ${f.jobId} failed at ${f.at}: ${f.detail}`,
        metric: 'reported by an agent',
        fix: BRAIN_LIMIT_FIX,
      };
    return {
      status: 'fail',
      detail: `job ${f.jobId} failed at ${f.at}: ${f.detail}`,
      metric: 'reported by an agent',
      fix: SETUP_TOKEN_FIX.replace('add it', 'add or replace it'),
    };
  }

  /** A job failed because claude refused the token: show it on the Claude token row until a step or a new token. */
  noteBrainFailure(detail: string, jobId: string): void {
    this.setBrainFailure({
      detail: detail.slice(0, 400),
      jobId,
      at: this.d.clock.now().toISOString(),
      tokenRef: this.tokenRef(),
      kind: 'auth',
      until: null,
    });
    this.brainCache = null;
    this.log('warn', 'Claude token: a job failed on the token; the Claude token health check now fails', { job_id: jobId });
  }

  /** A job stopped on the plan's usage limit or an overload: the row warns until the reset (or a while), a step or a new token. */
  private noteBrainLimit(detail: string, jobId: string): void {
    if (this.brainFailure?.kind === 'auth') return; // a token failure says more
    const now = this.d.clock.now().getTime();
    // nosemgrep: regex_dos -- anchored literal; the reset parser is bounded (usageLimitResetAt)
    const reset = BRAIN_USAGE_LIMIT.test(detail) ? usageLimitResetAt(detail) : Number.NaN;
    // nosemgrep: regex_dos -- anchored literal, linear
    const until = Number.isFinite(reset) ? reset : now + (BRAIN_USAGE_LIMIT.test(detail) ? BRAIN_LIMIT_SHOW_MS : BRAIN_OVERLOAD_SHOW_MS);
    this.setBrainFailure({
      detail: detail.slice(0, 400),
      jobId,
      at: new Date(now).toISOString(),
      tokenRef: this.tokenRef(),
      kind: 'limit',
      until,
    });
    this.log('warn', 'Claude token: a job stopped on a Claude usage limit or overload; the Claude token health check now warns', {
      job_id: jobId,
      until: new Date(until).toISOString(),
    });
  }

  private setBrainFailure(f: BrainFailure): void {
    this.brainFailure = f;
    const def = this.defs().find((x) => x.id === 'brain');
    if (!def) return;
    this.record(def, this.brainFailureResult(f), 0);
    this.publish();
  }

  private cliMissingResult(m: CliMissing): CheckResult {
    return { status: 'fail', detail: `job ${m.jobId} failed at ${m.at}: ${m.detail}`, metric: 'reported by an agent', fix: CLAUDE_CLI_FIX };
  }

  /** A job failed because its agent has no Claude CLI: the Agents row fails until an agent makes a step. */
  noteCliMissing(detail: string, jobId: string): void {
    this.cliMissing = { detail: detail.slice(0, 400), jobId, at: this.d.clock.now().toISOString() };
    const def = this.defs().find((x) => x.id === 'agents');
    if (!def) return;
    this.record(def, this.cliMissingResult(this.cliMissing), 0);
    this.log('warn', 'Agents: a job failed because its agent has no Claude CLI; the Agents health check now fails', { job_id: jobId });
    this.publish();
  }

  private clearCliMissing(): void {
    this.cliMissing = null;
    this.results.delete('agents');
    this.log('info', 'Agents: an agent made a step; the Claude CLI failure is cleared');
    this.publish();
  }

  private clearBrainFailure(why = 'a job made a step again'): void {
    this.brainFailure = null;
    // Back to "not checked yet" until the next run (at most a minute away) validates the token again.
    this.results.delete('brain');
    this.log('info', `Claude token: ${why}; the Claude token failure is cleared`);
    this.publish();
  }

  /** The checks that exist for the current settings and projects. */
  defs(): CheckDef[] {
    const s = this.d.settings.get();
    const projects = this.store.projects();
    const active = (endpointId: string) => this.d.visionActive().get(endpointId) ?? 0;
    return [
      { id: 'control', kind: 'control', name: 'Control', run: () => checkControl(this.d) },
      ...s.vision_endpoints.map(
        (ep): CheckDef => ({
          id: `vision:${ep.id}`,
          kind: 'vision',
          name: `Vision · ${ep.name}`,
          run: async (onDemand) => {
            const n = active(ep.id);
            const config = visionProbeKey(ep);
            const reuse = onDemand ? null : this.reusablePaidProbe(ep.id, config);
            const r = await checkVision(this.d, ep, n, reuse);
            this.visionFacts.set(ep.id, { facts: r.facts, active: n });
            if (r.paid && r.paid !== reuse) {
              this.visionPaid.set(ep.id, { config, keyRef: ep.api_key_ref, probe: r.paid });
              this.recordPaidCalls(ep, r.paid);
            }
            const { facts: _, paid: __, ...result } = r;
            return result;
          },
        }),
      ),
      {
        id: 'agents',
        kind: 'agents',
        name: 'Agents',
        // What a job saw wins: control can't look inside an agent image for the Claude CLI.
        run: () => (this.cliMissing ? this.cliMissingResult(this.cliMissing) : checkAgents(this.d)),
      },
      { id: 'hosts', kind: 'hosts', name: 'Hosts', run: () => checkHosts(this.d) },
      {
        id: 'brain',
        kind: 'brain',
        name: 'Claude token',
        run: async (onDemand) => {
          const f = this.brainFailure;
          // What a job saw wins until the token changes: control often can't validate it itself.
          if (f && f.tokenRef === this.tokenRef() && (f.until === null || this.d.clock.now().getTime() < f.until))
            return this.brainFailureResult(f);
          this.brainFailure = null;
          const r = await checkBrainToken(this.d, this.brainCache, onDemand ? BRAIN_CACHE_ON_DEMAND_MS : BRAIN_CACHE_PERIODIC_MS);
          this.brainCache = r.cache;
          return r.result;
        },
      },
      ...appEntries(projects).map(
        (a): CheckDef => ({
          id: `target:${a.key}`,
          kind: 'target',
          name: `Target app · ${appLabel(a)}`,
          run: async (onDemand) => checkApp(this.d, await this.appFacts(a, onDemand)),
        }),
      ),
      ...projects
        .filter((p) => !projectApps(p).length)
        .map((p): CheckDef => ({ id: `target:${p.id}`, kind: 'target', name: `Target app · ${p.name}`, run: () => checkTarget(p) })),
      ...projects
        .filter((p) => p.github)
        .map((p): CheckDef => ({ id: `github:${p.id}`, kind: 'github', name: `GitHub · ${p.name}`, run: () => checkGitHub(this.d, p) })),
      { id: 'embedder', kind: 'embedder', name: 'Embedder', run: () => checkEmbedder(this.d) },
      ...(hasWarmPoolRow(this.d)
        ? [{ id: 'hosts:warm', kind: 'hosts' as const, name: 'Warm pool', run: () => checkWarmPool(this.d) }]
        : []),
      ...(this.d.holds ? [{ id: 'queue', kind: 'queue' as const, name: 'Queue', run: () => checkQueue(this.d.holds!) }] : []),
      // A disabled engine has no rows: an install without one looks exactly as before.
      ...(this.d.engine?.().enabled ? this.engineDefs() : []),
    ];
  }

  /** The engine row and its parts' rows. They share one probe: a run (or a row's Test) asks the engine once. */
  private engineDefs(): CheckDef[] {
    const probe = this.d.engineCheck;
    let shared: Promise<EngineCheck> | null = null;
    const d: EngineCheckDeps = probe ? { ...this.d, engineCheck: () => (shared ??= probe()) } : this.d;
    // Each row calls its check by name: the docs generator reads the function from `run`.
    return [
      { id: 'engine', kind: 'engine', name: 'Engine', run: () => checkEngine(d) },
      { id: 'engine:perception', kind: 'engine', name: 'Engine · perception', run: () => checkPerception(d) },
      { id: 'engine:contract', kind: 'engine', name: 'Engine · contract', run: () => checkContract(d) },
      { id: 'engine:capabilities', kind: 'engine', name: 'Engine · capabilities', run: () => checkCapabilities(d) },
    ];
  }

  /** The paid calls of a fresh probe are usage: no project, purpose `health_check` (Usage counts them per bucket). */
  private recordPaidCalls(ep: VisionEndpoint, probe: VisionPaidProbe): void {
    for (const c of probe.calls)
      upsert(this.d.db, 'usage_records', {
        id: newId('usage', Date.parse(probe.at)),
        project_id: null,
        at: probe.at,
        source: 'vision',
        purpose: 'health_check',
        model: ep.model,
        agent_id: null,
        job_id: null,
        session_id: null,
        persona_id: null,
        step_id: null,
        vision_endpoint_id: ep.id,
        input_tokens: c.input_tokens,
        output_tokens: c.output_tokens,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        image_count: c.image_count,
        duration_ms: c.duration_ms,
        cost_usd: null,
      });
  }

  /**
   * A write to a global secret: paid vision probes that ran with it are stale, so the next run pays for new ones; a
   * Claude token validation or job failure seen with it no longer holds, so the token is checked again.
   */
  secretWritten(name: string): void {
    for (const [endpointId, last] of this.visionPaid) if (secretName(last.keyRef) === name) this.visionPaid.delete(endpointId);
    if (this.brainCache && secretName(this.brainCache.ref) === name) this.brainCache = null;
    if (this.brainFailure && secretName(this.brainFailure.tokenRef) === name) this.clearBrainFailure('the token secret was written');
  }

  /** The last paid vision probe, if a periodic run may show it instead of paying for new calls. */
  private reusablePaidProbe(endpointId: string, config: string): VisionPaidProbe | null {
    const last = this.visionPaid.get(endpointId);
    if (!last || last.config !== config) return null;
    const p = last.probe;
    const ok = RANK[p.chat.status] < RANK.warn && (!p.locate || RANK[p.locate.status] < RANK.warn);
    const age = this.d.clock.now().getTime() - Date.parse(p.at);
    if (age < (ok ? VISION_PAID_PERIODIC_MS : VISION_PAID_RETRY_MS)) return p;
    // A job made vision calls through this endpoint within the period: it works, no need to pay for a probe.
    return ok && this.visionUsedSince(endpointId, this.d.clock.now().getTime() - VISION_PAID_PERIODIC_MS) ? p : null;
  }

  private visionUsedSince(endpointId: string, since: number): boolean {
    return !!one(
      this.d.db,
      "SELECT 1 AS used FROM usage_records WHERE source = 'vision' AND vision_endpoint_id = ? AND at >= ? AND purpose != 'health_check' LIMIT 1",
      endpointId,
      new Date(since).toISOString(),
    );
  }

  private async runDef(def: CheckDef, onDemand: boolean): Promise<HealthCheck> {
    const t0 = Date.now();
    let r: CheckResult;
    try {
      let timer: NodeJS.Timeout | undefined;
      r = await Promise.race([
        Promise.resolve(def.run(onDemand)),
        new Promise<CheckResult>((resolve) => {
          timer = setTimeout(
            () => resolve({ status: 'fail', detail: `check timed out after ${CHECK_TIMEOUT_MS / 1000} s` }),
            CHECK_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    } catch (e) {
      r = { status: 'fail', detail: `check crashed: ${errorMessage(e)}` };
    }
    return this.record(def, r, Math.max(0, Date.now() - t0));
  }

  private record(def: CheckDef, r: CheckResult, durationMs: number): HealthCheck {
    const check: HealthCheck = {
      id: def.id,
      kind: def.kind,
      name: def.name,
      status: r.status,
      detail: r.detail,
      metric: r.metric ?? null,
      fix: r.status === 'ok' ? null : (r.fix ?? null),
      checked_at: this.d.clock.now().toISOString(),
      duration_ms: durationMs,
      ...(r.source !== undefined ? { source: r.source } : {}),
      ...(r.used_by ? { used_by: r.used_by } : {}),
      ...(r.unhealthy ? { unhealthy: r.unhealthy } : {}),
    };
    this.results.set(def.id, check);
    return check;
  }

  /** Run every check (or one) now. Concurrent full runs share one execution. */
  async run(checkId: string | null = null, onDemand = true): Promise<HealthReport> {
    if (checkId !== null) {
      const def = this.defs().find((x) => x.id === checkId);
      if (!def) throw notFound('health check', checkId);
      await this.runDef(def, onDemand);
      return this.publish();
    }
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        // The hosts watch every app a project tests (sent only when the list changed).
        this.d.apps?.watch(appEntries(this.store.projects()));
        await Promise.all(this.defs().map((def) => this.runDef(def, onDemand)));
        this.lastRunAt = this.d.clock.now().toISOString();
        return this.publish();
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private publish(): HealthReport {
    const r = this.report();
    this.bus.publish(null, { type: 'health.updated', summary: r.summary });
    this.logChanges(r.checks);
    return r;
  }

  private logChanges(checks: HealthCheck[]): void {
    for (const c of checks) {
      if (!this.results.has(c.id)) continue;
      const before = this.logged.get(c.id);
      const previous = before?.status ?? 'unknown';
      this.logged.set(c.id, { status: c.status, detail: c.detail });
      const bad = c.status === 'warn' || c.status === 'fail';
      // A failing row whose cause changed (a 429 that became a 401) is news too; an ok row's detail is not.
      const newCause = bad && c.status === previous && before?.detail !== c.detail;
      if (c.status === previous && !newCause) continue;
      this.log(bad ? 'warn' : 'info', 'health check changed', {
        check_id: c.id,
        name: c.name,
        status: c.status,
        previous,
        detail: c.detail,
        ...(newCause ? { previous_detail: before?.detail ?? null } : {}),
        ...(c.fix ? { fix: c.fix } : {}),
      });
    }
  }

  /** Latest results; checks that haven't run yet show as `unknown`. Removed endpoints/projects drop out. */
  report(): HealthReport {
    const checks = this.defs().map(
      (def): HealthCheck =>
        this.results.get(def.id) ?? {
          id: def.id,
          kind: def.kind,
          name: def.name,
          status: 'unknown',
          detail: 'not checked yet',
          metric: null,
          fix: null,
          checked_at: this.d.clock.now().toISOString(),
          duration_ms: 0,
        },
    );
    return { checks, summary: this.summarize(checks), interval_ms: HEALTH_INTERVAL_MS, running: this.inflight !== null };
  }

  /**
   * Settings → Vision **Test**: run the endpoint's Health check now (the row updates too) and return it with what it
   * measured. The Test and the Health page give one verdict.
   */
  async testVision(endpointId: string): Promise<{ check: HealthCheck; facts: VisionFacts; active: number }> {
    this.visionFacts.delete(endpointId);
    const report = await this.run(`vision:${endpointId}`);
    const check = report.checks.find((c) => c.id === `vision:${endpointId}`)!;
    // A crash or timeout has no measurements: the check's detail is the problem.
    const measured = this.visionFacts.get(endpointId) ?? {
      facts: { reachable: false, latency_ms: null, context_tokens: null, thinking_detected: null, problems: [check.detail] },
      active: this.d.visionActive().get(endpointId) ?? 0,
    };
    return { check, ...measured };
  }

  /** Latest status of one check; null before it ran. */
  status(checkId: string): HealthStatus | null {
    return this.results.get(checkId)?.status ?? null;
  }

  summary(): HealthSummary {
    return this.report().summary;
  }

  private summarize(checks: HealthCheck[]): HealthSummary {
    const count = (s: HealthStatus) => checks.filter((c) => c.status === s).length;
    const ran = checks.filter((c) => this.results.has(c.id));
    const worst = ran.reduce<HealthStatus>((w, c) => (RANK[c.status] > RANK[w] ? c.status : w), ran.length ? 'ok' : 'unknown');
    return {
      status: worst,
      ok: count('ok'),
      warn: count('warn'),
      fail: count('fail'),
      problems: checks
        .filter((c) => c.status === 'warn' || c.status === 'fail')
        .sort((a, b) => RANK[b.status] - RANK[a.status])
        .map((c) => ({ check_id: c.id, name: c.name, status: c.status, detail: c.detail })),
      checked_at: this.lastRunAt,
    };
  }

  /** Re-run everything every 60 s (server only; tests call run()). */
  start(intervalMs = HEALTH_INTERVAL_MS): void {
    if (this.timer) return;
    const tick = () => void this.run(null, false).catch((e) => this.log('error', 'health run failed', { error: errorMessage(e) }));
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
