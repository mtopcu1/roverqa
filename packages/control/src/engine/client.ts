// Control's HTTP client for an optional engine (docs/reference/engine-contract.md). Control is the only caller: agents
// report to control, and control forwards facts, pulls leads and asks for verification plans here. The engine never
// calls control back.
//
// Every call:
// - agrees on a contract version first (POST /hello), and asks again after the engine forgets it, after a call the
//   engine didn't answer (network error or timeout: it may come back as another build) and every HELLO_REFRESH_MS, so what it offers
//   (capabilities) is never older than that,
// - sends the bearer token that `token_ref` resolves to on control, read on every call so a rotated secret applies at
//   once (the value is never logged),
// - is cut off after a timeout (10 s; a round's judging gets `round_timeout_ms`, and an engine with `round_status`
//   judges in the background while control polls),
// - is retried with backoff on a network error, a timeout, 429 and 5xx (honouring Retry-After),
// - goes through a circuit breaker: after a run of failed calls the engine is left alone for a cool-down, then one
//   call tries it again.
// An answer that doesn't match the contract is an error, never trusted.
import {
  ActEffectList,
  type ActionFact,
  type CreatePlanRequest,
  DEFAULT_ENGINE_ROUND_TIMEOUT_MS,
  ElementDetail,
  ElementList,
  ENGINE_API_PREFIX,
  ENGINE_CONTRACT_HEADER,
  ENGINE_CONTRACT_VERSION,
  ENGINE_MAX_FACTS_PER_BATCH,
  ENGINE_MAX_RECORDS_PER_BATCH,
  ENGINE_ROUTES_V2,
  type EngineCapability,
  EngineError,
  type EngineFindScreenRequest,
  EngineFindScreenResponse,
  EngineHealth,
  type EngineHealthComponent,
  type EngineHello,
  EngineHelloResponse,
  type EngineIdentifyRequest,
  EngineIdentifyResponse,
  EngineMapState,
  type EngineProbe,
  EngineRecorded,
  EngineRuleset,
  type EngineSettings,
  EngineSteering,
  type EngineSteeringRequest,
  EngineUsage,
  errorMessage,
  IngestFactsResponse,
  type IngestRecord,
  IngestRecordsResponse,
  Lead,
  LeadPage,
  type Logger,
  negotiateEngineContract,
  PlanNextStep,
  Revisit,
  RevisitList,
  type RoundEndedRequest,
  RoundStatus,
  type RouteEdgeBroken,
  type RulesetSettings,
  RulesetSettingsAck,
  type RuleTestRequest,
  RuleTestResult,
  SUPPORTED_ENGINE_CONTRACT_VERSIONS,
  speaksRecords,
  type VerifyAttempt,
  VerifyPlan,
  VerifyReport,
} from '@roverqa/shared';
import { z } from 'zod';
import type { Clock } from '../util/clock.js';

export type EngineFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Why a call failed. The engine's own codes (EngineError), plus control's:
 * - `disabled`: the engine is off in control's config; nothing was sent.
 * - `no_token`: `token_ref` resolves to nothing on control; nothing was sent.
 * - `circuit_open`: the breaker is open after repeated failures; nothing was sent.
 * - `no_common_version`: the engine speaks no contract version control does.
 * - `network`, `timeout`: no answer.
 * - `bad_response`: an answer that doesn't match the contract.
 */
export type EngineCallErrorCode =
  | EngineError['error']['code']
  | 'disabled'
  | 'no_token'
  | 'circuit_open'
  | 'no_common_version'
  | 'network'
  | 'timeout'
  | 'bad_response';

export class EngineCallError extends Error {
  constructor(
    readonly code: EngineCallErrorCode,
    message: string,
    /** HTTP status of the last answer; null when there was none. */
    readonly status: number | null = null,
    /** Seconds the engine asked to wait (Retry-After), when it said. */
    readonly retryAfterS: number | null = null,
  ) {
    super(message);
    this.name = 'EngineCallError';
  }

  /** Worth trying again later: no answer, or the engine said it is busy or broken. */
  get transient(): boolean {
    return (
      this.code === 'network' ||
      this.code === 'timeout' ||
      this.code === 'circuit_open' ||
      this.code === 'unavailable' ||
      this.code === 'internal' ||
      this.status === 429 ||
      (this.status !== null && this.status >= 500)
    );
  }
}

export interface EngineClientOptions {
  /** Read on every call: a changed config (or token) applies without a restart. */
  settings: () => EngineSettings;
  /** Resolves `token_ref` (SecretStore.resolve); null = not set. */
  resolveToken: (ref: string) => string | null;
  fetch: EngineFetch;
  clock: Clock;
  /** Control's release, sent in the hello. */
  controlVersion: string;
  log?: Logger;
  /** Waits between retries; tests pass a fake. */
  sleep?: (ms: number) => Promise<void>;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
  /** Attempts per call, the first included. Default 3. */
  attempts?: number;
  /** First retry delay, doubled each retry. Default 250 ms. */
  backoffMs?: number;
  /** Longest wait between retries, Retry-After included. Default 10 s. */
  maxBackoffMs?: number;
  /** How long an agreed hello is used before the engine is asked again. Default HELLO_REFRESH_MS. */
  helloRefreshMs?: number;
  /** Failed calls in a row that open the breaker. Default 5. */
  breakerThreshold?: number;
  /** How long an open breaker keeps calls away. Default 30 s. */
  breakerCooldownMs?: number;
}

/** The agreed contract: the version on every call, and what the engine offers. */
export interface EngineSession {
  contract_version: number;
  engine_version: string;
  capabilities: EngineCapability[];
}

export type BreakerState = 'closed' | 'open' | 'half_open';

/** What the health row shows: the probe (engineHealthStatus reads it) and one line about it. */
export interface EngineCheck extends EngineProbe {
  detail: string;
  engine_version: string | null;
  /** What the engine offers (the agreed hello); null when it wasn't reached. */
  capabilities: EngineCapability[] | null;
  /** Its parts from GET /health (`perception`, ...); null when it wasn't reached or reports none. */
  components: EngineHealthComponent[] | null;
}

interface Call<T> {
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  body?: unknown;
  response: z.ZodType<T>;
  /** What the path is under; the older routes when missing, nothing for a path the contract writes in full. */
  prefix?: string;
  /** Skip the breaker and retries: the health probe sees the engine as it is. */
  probe?: boolean;
  /** This call's timeout instead of the client's. */
  timeoutMs?: number;
}

/** Longest control waits for a round the engine judges in the background, its polls included. */
export const ENGINE_ROUND_JUDGING_MAX_MS = 30 * 60_000;

/** How often the hello is renewed while the engine keeps answering: a capability it adds shows up within this. */
export const HELLO_REFRESH_MS = 5 * 60_000;

export class EngineClient {
  private session: EngineSession | null = null;
  /** When `session` was agreed (clock ms). */
  private agreedAt = 0;
  /** A call got no answer (network error, timeout): the engine may come back as another build, so hello again. */
  private stale = false;
  /** The last contract agreed, kept while the engine is asked again (a restart): what it offers doesn't flicker. */
  private known: EngineSession | null = null;
  private helloing: Promise<EngineSession> | null = null;
  private failures = 0;
  private openUntil = 0;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly refreshMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly o: EngineClientOptions) {
    this.timeoutMs = o.timeoutMs ?? 10_000;
    this.attempts = Math.max(1, o.attempts ?? 3);
    this.backoffMs = o.backoffMs ?? 250;
    this.maxBackoffMs = o.maxBackoffMs ?? 10_000;
    this.threshold = Math.max(1, o.breakerThreshold ?? 5);
    this.cooldownMs = o.breakerCooldownMs ?? 30_000;
    this.refreshMs = o.helloRefreshMs ?? HELLO_REFRESH_MS;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get enabled(): boolean {
    return this.o.settings().enabled;
  }

  /** The agreed contract; null until the first call, after the engine forgot it, or when it is due to be renewed. */
  get agreed(): EngineSession | null {
    return this.current();
  }

  /**
   * Whether the engine offers a capability: enabled, and listed in the last hello. False before the first hello and
   * for an older engine that doesn't list it; control then keeps its own way for that feature.
   */
  serves(capability: EngineCapability): boolean {
    // `known`, not `current()`: what the engine offers doesn't flicker off while the hello is renewed.
    return this.enabled && !!this.known?.capabilities.includes(capability);
  }

  breaker(): BreakerState {
    if (this.failures < this.threshold) return 'closed';
    return this.now() < this.openUntil ? 'open' : 'half_open';
  }

  /** Agrees on a contract version (POST /hello); later calls reuse it until the engine says it doesn't know it. */
  hello(): Promise<EngineSession> {
    const current = this.current();
    if (current) return Promise.resolve(current);
    this.helloing ??= this.doHello().finally(() => {
      this.helloing = null;
    });
    return this.helloing;
  }

  /** Sends action facts, at most ENGINE_MAX_FACTS_PER_BATCH. Safe to retry: the engine skips ids it has. */
  ingestFacts(facts: readonly ActionFact[]): Promise<IngestFactsResponse> {
    if (!facts.length) return Promise.resolve({ accepted: 0, duplicates: 0 });
    if (facts.length > ENGINE_MAX_FACTS_PER_BATCH)
      throw new RangeError(`at most ${ENGINE_MAX_FACTS_PER_BATCH} facts per batch, got ${facts.length}`);
    return this.call({ method: 'POST', path: '/facts', body: { facts }, response: IngestFactsResponse });
  }

  /**
   * Sends records as they are, at most ENGINE_MAX_RECORDS_PER_BATCH, in the order given. Nothing is checked or
   * changed on the way: what the engine makes of a record is the engine's to say. Safe to retry: the engine skips a
   * record it has under the same stream and number.
   */
  async ingestRecords(records: readonly IngestRecord[]): Promise<IngestRecordsResponse> {
    if (!records.length) return { accepted: 0, duplicates: 0, start_screens: [] };
    if (records.length > ENGINE_MAX_RECORDS_PER_BATCH)
      throw new RangeError(`at most ${ENGINE_MAX_RECORDS_PER_BATCH} records per batch, got ${records.length}`);
    const agreed = await this.hello();
    if (!speaksRecords(agreed.contract_version))
      throw new EngineCallError('version_unsupported', `the engine agreed on contract v${agreed.contract_version}, which has no records`);
    return this.call({ method: 'POST', path: recordsPath(), prefix: '', body: { records }, response: IngestRecordsResponse });
  }

  /** One page of a project's leads after `cursor` (null = from the start). */
  leads(projectId: string, cursor: string | null, limit = 100): Promise<LeadPage> {
    const q = new URLSearchParams({ project_id: projectId, limit: String(limit) });
    if (cursor) q.set('cursor', cursor);
    return this.call({ method: 'GET', path: `/leads?${q}`, response: LeadPage });
  }

  createPlan(req: CreatePlanRequest): Promise<VerifyPlan> {
    return this.call({ method: 'POST', path: '/plans', body: req, response: VerifyPlan });
  }

  recordAttempt(planId: string, attempt: VerifyAttempt): Promise<void> {
    return this.call({ method: 'POST', path: `/plans/${enc(planId)}/attempts`, body: attempt, response: Ok }).then(() => {});
  }

  /** How long one round call (or poll) may take: judging reads every attempt's frames. */
  private roundTimeoutMs(): number {
    return this.o.settings().round_timeout_ms ?? DEFAULT_ENGINE_ROUND_TIMEOUT_MS;
  }

  /**
   * The round ended: what next. An engine with `round_status` may answer `judging` at once; control then polls the
   * round's status (after the `poll_after_ms` it asks for) until it is judged, at most ENGINE_ROUND_JUDGING_MAX_MS.
   */
  async roundEnded(planId: string, req: RoundEndedRequest): Promise<PlanNextStep> {
    const timeoutMs = this.roundTimeoutMs();
    const path = `/plans/${enc(planId)}/rounds`;
    // What the engine offers decides the request: agree on it first.
    await this.hello();
    if (!this.serves('round_status')) return this.call({ method: 'POST', path, body: req, response: PlanNextStep, timeoutMs });
    const until = this.now() + ENGINE_ROUND_JUDGING_MAX_MS;
    let status = await this.call({ method: 'POST', path, body: { ...req, accept_judging: true }, response: RoundStatus, timeoutMs });
    while (status.next === 'judging') {
      if (this.now() + status.poll_after_ms > until)
        throw new EngineCallError(
          'timeout',
          `round ${req.strategy} of plan ${planId}: not judged within ${ENGINE_ROUND_JUDGING_MAX_MS} ms`,
        );
      await this.sleep(status.poll_after_ms);
      status = await this.call({ method: 'GET', path: `${path}/${req.strategy}`, response: RoundStatus, timeoutMs });
    }
    return status;
  }

  report(planId: string): Promise<VerifyReport> {
    return this.call({ method: 'GET', path: `/plans/${enc(planId)}/report`, response: VerifyReport });
  }

  // The map, while the engine serves it (docs/reference/engine-contract.md#map-routes).

  /** A project's map: screens, transitions, flows and the start screen (GET /map/snapshot). */
  mapSnapshot(projectId: string): Promise<EngineMapState> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({ method: 'GET', path: `/map/snapshot?${q}`, response: EngineMapState });
  }

  /** Which screen an observation shows. Safe to retry: the engine answers a known observation id the same way. */
  identify(req: EngineIdentifyRequest): Promise<EngineIdentifyResponse> {
    return this.call({ method: 'POST', path: '/map/observations', body: req, response: EngineIdentifyResponse });
  }

  /** Known screens by name or description (POST /map/find-screen). */
  findScreen(req: EngineFindScreenRequest): Promise<EngineFindScreenResponse> {
    return this.call({ method: 'POST', path: '/map/find-screen', body: req, response: EngineFindScreenResponse });
  }

  /** What to try next in a project, ranked (POST /map/steering). */
  steering(req: EngineSteeringRequest): Promise<EngineSteering> {
    return this.call({ method: 'POST', path: '/map/steering', body: req, response: EngineSteering });
  }

  /** A route edge broke on replay. Safe to retry: idempotent by the break's id. */
  edgeBroken(e: RouteEdgeBroken): Promise<void> {
    return this.call({ method: 'POST', path: '/map/broken-edges', body: e, response: EngineRecorded }).then(() => {});
  }

  /** A user filed a warning: the engine marks the lead promoted and returns it. */
  promoteLead(leadId: string, projectId: string): Promise<Lead> {
    return this.call({ method: 'POST', path: `/leads/${enc(leadId)}/promote`, body: { project_id: projectId }, response: Lead });
  }

  /** What the engine spent on a project in a window (the `usage` capability): its perception's CPU time. */
  usage(projectId: string, from: string, to: string): Promise<EngineUsage> {
    const q = new URLSearchParams({ project_id: projectId, from, to });
    return this.call({ method: 'GET', path: `/usage?${q}`, response: EngineUsage });
  }

  /** A user dismissed a warning: the engine marks the lead dismissed, so it is never verified. Safe to repeat. */
  dismissLead(leadId: string, projectId: string): Promise<Lead> {
    return this.call({ method: 'POST', path: `/leads/${enc(leadId)}/dismiss`, body: { project_id: projectId }, response: Lead });
  }

  // Read views for the dashboard (docs/reference/engine-contract.md#view-routes).

  /** What a session's acts did, in seq order (GET /sessions/{session_id}/effects). */
  sessionEffects(projectId: string, sessionId: string): Promise<ActEffectList> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({ method: 'GET', path: `/sessions/${enc(sessionId)}/effects?${q}`, response: ActEffectList });
  }

  /** The elements the engine knows on one of its screens. */
  screenElements(projectId: string, screenId: string): Promise<ElementList> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({ method: 'GET', path: `/map/screens/${enc(screenId)}/elements?${q}`, response: ElementList });
  }

  /** One element: identity, uses, similar elements, patterns, deviations. */
  element(projectId: string, elementId: string): Promise<ElementDetail> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({ method: 'GET', path: `/map/elements/${enc(elementId)}?${q}`, response: ElementDetail });
  }

  /** A screen's revisits, newest first. */
  screenRevisits(projectId: string, screenId: string): Promise<RevisitList> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({ method: 'GET', path: `/map/screens/${enc(screenId)}/revisits?${q}`, response: RevisitList });
  }

  /** One revisit: the last visit and this one, with what changed and why. */
  screenRevisit(projectId: string, screenId: string, revisitId: string): Promise<Revisit> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({
      method: 'GET',
      path: `/map/screens/${enc(screenId)}/revisits/${enc(revisitId)}?${q}`,
      response: Revisit,
    });
  }

  // The ruleset, while the engine serves it (docs/reference/engine-contract.md#ruleset-routes).

  /** The engine's shipped rules for a project (GET /ruleset). */
  shippedRules(projectId: string): Promise<EngineRuleset> {
    const q = new URLSearchParams({ project_id: projectId });
    return this.call({ method: 'GET', path: `/ruleset?${q}`, response: EngineRuleset });
  }

  /** A project's whole ruleset settings. Safe to retry: the engine keeps the highest version it was sent. */
  putRulesetSettings(settings: RulesetSettings): Promise<RulesetSettingsAck> {
    return this.call({ method: 'PUT', path: '/ruleset/settings', body: settings, response: RulesetSettingsAck });
  }

  /** Tries a user rule on a run's sessions; nothing is saved. */
  testRule(req: RuleTestRequest): Promise<RuleTestResult> {
    return this.call({ method: 'POST', path: '/ruleset/test', body: req, response: RuleTestResult });
  }

  /**
   * The health row's probe: hello when not agreed yet, then GET /health, once each, past the breaker (a probe that
   * gets an answer closes it). Never throws.
   */
  async check(): Promise<EngineCheck> {
    const s = this.o.settings();
    const base = { enabled: s.enabled, engine_version: null, capabilities: null, components: null };
    if (!s.enabled) return { ...base, health: null, reachable: false, detail: 'engine disabled' };
    try {
      const agreed = this.current() ?? (await this.doHello(true));
      const h = await this.call({ method: 'GET', path: '/health', response: EngineHealth, probe: true });
      if (h.contract_version !== agreed.contract_version) {
        // The engine restarted on another version: agree again on the next call.
        this.session = null;
      }
      return {
        enabled: true,
        reachable: true,
        health: h.status,
        contract_version: agreed.contract_version,
        engine_version: h.engine_version,
        capabilities: agreed.capabilities,
        components: h.components ?? null,
        detail: `${h.status}: ${h.detail || 'no detail'} (engine ${h.engine_version}, contract v${agreed.contract_version})`,
      };
    } catch (e) {
      const err = asCallError(e);
      if (err.code === 'no_common_version')
        return { ...base, enabled: true, reachable: true, health: null, contract_version: null, detail: err.message };
      if (unanswered(err)) this.stale = true;
      return { ...base, enabled: true, reachable: false, health: null, detail: err.message };
    }
  }

  /** The agreed session while it is fresh: not older than the refresh interval, and every call since was answered. */
  private current(): EngineSession | null {
    if (!this.session || this.stale || this.now() - this.agreedAt >= this.refreshMs) return null;
    return this.session;
  }

  private async doHello(probe = false): Promise<EngineSession> {
    const body: EngineHello = {
      contract_version: ENGINE_CONTRACT_VERSION,
      supported_versions: [...SUPPORTED_ENGINE_CONTRACT_VERSIONS],
      control_version: this.o.controlVersion,
    };
    let r: EngineHelloResponse;
    try {
      r = await this.call({ method: 'POST', path: '/hello', body, response: EngineHelloResponse, hello: true, probe });
    } catch (e) {
      const err = asCallError(e);
      if (err.code === 'version_unsupported') {
        this.known = null;
        throw noCommonVersion(err.message);
      }
      throw err;
    }
    const v = negotiateEngineContract(SUPPORTED_ENGINE_CONTRACT_VERSIONS, r.supported_versions);
    if (v === null || !SUPPORTED_ENGINE_CONTRACT_VERSIONS.some((x) => x === r.contract_version)) {
      this.known = null;
      throw noCommonVersion(speaks(r.supported_versions));
    }
    const before = this.known;
    this.session = { contract_version: r.contract_version, engine_version: r.engine_version, capabilities: r.capabilities };
    this.known = this.session;
    this.agreedAt = this.now();
    this.stale = false;
    // A renewal that changes nothing isn't news; a first agreement or a changed engine is.
    if (before && sameSession(before, this.session)) return this.session;
    this.o.log?.('info', before ? 'engine contract changed' : 'engine contract agreed', {
      contract_version: r.contract_version,
      engine_version: r.engine_version,
      capabilities: r.capabilities,
    });
    return this.session;
  }

  private async call<T>(c: Call<T> & { hello?: boolean }): Promise<T> {
    const s = this.o.settings();
    if (!s.enabled || !s.url || !s.token_ref) throw new EngineCallError('disabled', 'the engine is disabled in control’s config');
    const token = this.o.resolveToken(s.token_ref);
    if (!token) throw new EngineCallError('no_token', `the engine token ${s.token_ref} is not set`);
    if (!c.probe && this.breaker() === 'open')
      throw new EngineCallError(
        'circuit_open',
        `the engine failed ${this.failures} calls in a row; resting until ${new Date(this.openUntil).toISOString()}`,
      );
    const attempts = c.probe ? 1 : this.attempts;
    let rehello = !c.hello;
    // A failed hello throws its own error: it was retried (and counted) as a call of its own.
    let version = c.hello ? null : (await this.hello()).contract_version;
    for (let i = 0; ; i++) {
      try {
        const out = await this.once(s.url, token, version, c);
        // A hello that answers doesn't close the breaker: the call it was made for has to.
        if (!c.hello) this.ok();
        return out;
      } catch (e) {
        const err = asCallError(e);
        if (unanswered(err)) this.stale = true;
        // The engine no longer knows the agreed version (it restarted, or was upgraded): agree again, once.
        if (err.code === 'version_unsupported' && rehello) {
          rehello = false;
          this.session = null;
          version = (await this.hello()).contract_version;
          i--;
          continue;
        }
        if (!err.transient || err.code === 'circuit_open' || i + 1 >= attempts) {
          if (err.transient) this.fail();
          throw err;
        }
        await this.sleep(this.delay(i, err));
      }
    }
  }

  private async once<T>(baseUrl: string, token: string, version: number | null, c: Call<T>): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (version !== null) headers[ENGINE_CONTRACT_HEADER] = String(version);
    if (c.body !== undefined) headers['content-type'] = 'application/json';
    const ctl = new AbortController();
    const timeoutMs = c.timeoutMs ?? this.timeoutMs;
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await this.o.fetch(joinUrl(baseUrl, c.path, c.prefix), {
        method: c.method,
        headers,
        ...(c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
        signal: ctl.signal,
        redirect: 'error',
      });
    } catch (e) {
      if (ctl.signal.aborted) throw new EngineCallError('timeout', `${c.method} ${c.path}: no answer within ${timeoutMs} ms`);
      throw new EngineCallError('network', `${c.method} ${c.path}: ${errorMessage(e)}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await readText(res, ctl);
    if (!res.ok) throw errorFrom(res, text, c);
    let json: unknown;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      throw new EngineCallError('bad_response', `${c.method} ${c.path}: the answer is not JSON`, res.status);
    }
    const parsed = c.response.safeParse(json);
    if (!parsed.success)
      throw new EngineCallError('bad_response', `${c.method} ${c.path}: ${z.prettifyError(parsed.error).split('\n')[0]}`, res.status);
    return parsed.data;
  }

  private delay(i: number, err: EngineCallError): number {
    const backoff = this.backoffMs * 2 ** i;
    const asked = err.retryAfterS !== null ? err.retryAfterS * 1000 : 0;
    return Math.min(this.maxBackoffMs, Math.max(backoff, asked));
  }

  private ok(): void {
    if (this.failures >= this.threshold) this.o.log?.('info', 'engine answers again: circuit closed');
    this.failures = 0;
    this.openUntil = 0;
  }

  private fail(): void {
    this.failures++;
    if (this.failures >= this.threshold) {
      if (this.failures === this.threshold)
        this.o.log?.('warn', 'engine circuit open', { failures: this.failures, cooldown_ms: this.cooldownMs });
      this.openUntil = this.now() + this.cooldownMs;
    }
  }

  private now(): number {
    return this.o.clock.now().getTime();
  }
}

const Ok = z.object({ ok: z.literal(true) });

/** The engine didn't answer at all: it may be restarting, or be replaced by another build. */
function unanswered(err: EngineCallError): boolean {
  return err.code === 'network' || err.code === 'timeout';
}

function sameSession(a: EngineSession, b: EngineSession): boolean {
  return (
    a.contract_version === b.contract_version &&
    a.engine_version === b.engine_version &&
    a.capabilities.length === b.capabilities.length &&
    a.capabilities.every((c) => b.capabilities.includes(c))
  );
}

const enc = encodeURIComponent;

/** The path of the records route, as the contract writes it. */
function recordsPath(): string {
  const route = ENGINE_ROUTES_V2.find((r) => r.operationId === 'engineIngestRecords');
  if (!route) throw new Error('the contract has no records route');
  return route.path;
}

/** The base URL may carry a path (`https://host/base`); routes go under it. */
function joinUrl(base: string, path: string, prefix: string = ENGINE_API_PREFIX): string {
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') end--;
  return `${base.slice(0, end)}${prefix}${path}`;
}

/** Answers above this are cut off: an engine answer is a page of leads at most. */
const MAX_BODY = 16 * 1024 * 1024;

async function readText(res: Response, ctl: AbortController): Promise<string> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_BODY) {
    ctl.abort();
    throw new EngineCallError('bad_response', `the answer is ${len} bytes, more than ${MAX_BODY}`, res.status);
  }
  try {
    const t = await res.text();
    if (t.length > MAX_BODY) throw new EngineCallError('bad_response', `the answer is more than ${MAX_BODY} bytes`, res.status);
    return t;
  } catch (e) {
    if (e instanceof EngineCallError) throw e;
    throw new EngineCallError('network', `the answer was cut off: ${errorMessage(e)}`, res.status);
  }
}

function errorFrom(res: Response, text: string, c: Call<unknown>): EngineCallError {
  const ra = res.headers.get('retry-after');
  const retryAfterS = ra && /^\d+$/.test(ra.trim()) ? Number(ra.trim()) : null;
  let body: EngineError | null = null;
  try {
    const p = EngineError.safeParse(JSON.parse(text));
    body = p.success ? p.data : null;
  } catch {
    body = null;
  }
  const code: EngineCallErrorCode = body?.error.code ?? codeOfStatus(res.status);
  const versions = body?.error.supported_versions;
  // A version refusal says which versions each side speaks, so the error says what to upgrade.
  const both = versions?.length ? ` (${speaks(versions)})` : '';
  const msg = body ? `${body.error.message}${both}` : `HTTP ${res.status}`;
  return new EngineCallError(code, `${c.method} ${c.path}: ${code}: ${msg}`, res.status, retryAfterS);
}

function codeOfStatus(status: number): EngineCallErrorCode {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 503 || status === 429) return 'unavailable';
  if (status >= 500) return 'internal';
  return 'bad_request';
}

function asCallError(e: unknown): EngineCallError {
  return e instanceof EngineCallError ? e : new EngineCallError('internal', errorMessage(e));
}

const speaks = (engine: readonly number[]) =>
  `the engine speaks contract ${engine.join(', ')}; control speaks ${SUPPORTED_ENGINE_CONTRACT_VERSIONS.join(', ')}`;
const noCommonVersion = (msg: string) => new EngineCallError('no_common_version', `no common contract version: ${msg}`);
