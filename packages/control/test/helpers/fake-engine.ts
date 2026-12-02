// An engine in memory, served through a fetch function, or over HTTP on 127.0.0.1 (`listen`): it speaks the engine
// contract (packages/shared/src/engine/routes.ts), checks the bearer token and the contract header, keeps the facts it
// got and serves leads a test puts in. Tests script failures with `fail` (status codes, network errors, hangs).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  type ActEffect,
  ActionFact,
  CreatePlanRequest,
  DismissLeadRequest,
  type ElementDetail,
  type ElementSummary,
  ENGINE_API_PREFIX,
  ENGINE_CONTRACT_HEADER,
  EngineFindScreenRequest,
  type EngineHealthState,
  EngineHello,
  EngineIdentifyRequest,
  type EngineMapState,
  type EngineSteerItem,
  EngineSteeringRequest,
  IngestFactsRequest,
  Lead,
  leadKind,
  PromoteLeadRequest,
  type Revisit,
  type RevisitSummary,
  RoundEndedRequest,
  RouteEdgeBroken,
  RulesetSettings,
  RuleTestRequest,
  type RuleTestResult,
  type Screen,
  type ShippedRule,
  VerifyAttempt,
  type VerifyPlan,
  type VerifyReport,
} from '@roverqa/shared';

/** The contract's sample files (packages/shared/fixtures/engine/), read fresh every time. */
export const engineFixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../../shared/fixtures/engine/${name}.json`, import.meta.url), 'utf8'));

export const sampleFact = (over: Partial<ActionFact> = {}): ActionFact => ActionFact.parse({ ...engineFixture('action-fact'), ...over });

/** The contract's sample lead (an app_vs_itself warning) with `over` on top. */
export const sampleLead = (over: Partial<Lead> = {}): Lead => Lead.parse({ ...engineFixture('lead'), ...over });

/** A ruleset suspect about `factId`. */
export const rulesetLead = (id: string, factId: string, over: Partial<Lead> = {}): Lead =>
  sampleLead({
    id,
    fact_id: factId,
    kind: 'suspect',
    oracle: { layer: 'ruleset', rule_id: 'r-count', limit: { value: 1, unit: null } },
    ...over,
  });

export type FakeFailure = { status: number; code?: string; retryAfter?: number } | 'network' | 'hang' | 'garbage';

export interface FakeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export class FakeEngine {
  token = 'engine-token-1';
  versions = [1];
  engineVersion = 'fake-1.0.0';
  status: EngineHealthState = 'ok';
  capabilities = [
    'action_facts',
    'leads',
    'verify_plans',
    'verify_reports',
    'map',
    'steering',
    'warning_dismiss',
    'plan_deadline',
    'ruleset',
    'something_newer',
  ];
  /** GET /health `components`; undefined = the engine reports none (an older engine). */
  components: { name: string; status: EngineHealthState; detail: string; metric?: string | null }[] | undefined;
  /** usage: perception CPU time and frames per project (GET /usage), over any window. */
  usage = new Map<string, { cpu_ms: number; frames: number }>();
  usageCalls: { project_id: string; from: string; to: string }[] = [];
  /** plan_deadline: how long a plan runs when the request leaves its deadline out. */
  planDeadlineMs = 45 * 60_000;
  /** The engine's clock, for the deadlines it sets. */
  now: () => string = () => new Date().toISOString();
  /** Facts by id, in the order they first arrived. */
  facts = new Map<string, ActionFact>();
  /** Every POST /facts batch, as the ids sent. */
  batches: string[][] = [];
  /** Leads per project, a feed in raise order (a lead raised again appears again); the cursor is the index after the last one served. */
  leads = new Map<string, Lead[]>();
  requests: FakeRequest[] = [];
  /** Failures to answer with, one per request, in order (only for paths matching `failOn`, default any). */
  failures: FakeFailure[] = [];
  failOn: RegExp = /./;
  /** The contract version agreed in the last hello; a request carrying another one gets version_unsupported. */
  agreed: number | null = null;
  /** Plans by id; the test fills `planFor` to decide what a plan looks like. */
  plans = new Map<string, { req: CreatePlanRequest; plan: VerifyPlan; attempts: VerifyAttempt[]; rounds: RoundEndedRequest[] }>();
  planFor: ((req: CreatePlanRequest, n: number) => VerifyPlan) | null = null;
  /** What a round ends with; default: done with `reportFor`. */
  nextFor:
    | ((planId: string, round: RoundEndedRequest) => { next: 'run_strategy'; strategy: number } | { next: 'done'; report: VerifyReport })
    | null = null;
  reports = new Map<string, VerifyReport>();
  /**
   * `round_status`: a round sent with `accept_judging` answers `judging`, and its status GET answers the next step on
   * the `judgingPolls`-th poll (0: the POST answers it at once). `pollAfterMs`: the wait each `judging` asks for.
   */
  judgingPolls = 0;
  pollAfterMs = 2_000;
  private judging = new Map<
    string,
    { polls: number; next: { next: 'run_strategy'; strategy: number } | { next: 'done'; report: VerifyReport } }
  >();
  /** Requests to paths matching `failOn` answer only after this long (real time); an abort still cuts them off. */
  slowMs = 0;
  /** Facts the engine refuses as invalid (the whole batch gets bad_request). */
  refuseFact: (f: ActionFact) => boolean = () => false;
  /**
   * The map per project. POST /map/observations adds a screen per identity key (id: a hash of project and key, as an
   * engine's own ids are) and counts visits; tests add transitions and flows and set `start_screen_id`.
   */
  maps = new Map<string, EngineMapState>();
  /** Observation id -> screen id, as identified. */
  identified = new Map<string, string>();
  /** The steering feed per project, in the order it is served. */
  steer = new Map<string, EngineSteerItem[]>();
  /** Broken edges by id. */
  broken = new Map<string, RouteEdgeBroken>();
  /** View routes (served with the `effects`, `elements`, `revisits` capabilities, which tests add). Act effects per session. */
  effects = new Map<string, ActEffect[]>();
  /** Elements per engine screen, and each element's detail by id. */
  elements = new Map<string, ElementSummary[]>();
  elementDetails = new Map<string, ElementDetail>();
  /** Revisits per engine screen: the picker summary and the full revisit. */
  revisits = new Map<string, { summary: RevisitSummary; revisit: Revisit }[]>();
  /** The shipped rules served for every project (GET /ruleset): the contract's sample. */
  shippedRules: ShippedRule[] = (engineFixture('engine-ruleset') as { rules: ShippedRule[] }).rules;
  /** Ruleset settings per project, the highest version sent. */
  rulesets = new Map<string, RulesetSettings>();
  /** What a rule trial answers; default: the contract's sample result. */
  testFor: (req: RuleTestRequest) => RuleTestResult = () => engineFixture('rule-test-result') as RuleTestResult;

  constructor(public baseUrl = 'http://engine.test:8700/base') {}

  /**
   * Serves this engine over HTTP on 127.0.0.1 and a free port, so control calls it with the real fetch. `baseUrl`
   * becomes the served URL.
   */
  async listen(): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
        const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
        try {
          const r = await this.fetch(new URL(req.url ?? '/', this.baseUrl).toString(), { method: req.method, headers, body });
          res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
          res.end(await r.text());
        } catch {
          res.destroy();
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const a = server.address();
    if (!a || typeof a === 'string') throw new Error('the fake engine has no port');
    this.baseUrl = `http://127.0.0.1:${a.port}`;
    return {
      url: this.baseUrl,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  }

  /** Forgets the agreed version, as an engine does when it restarts. */
  restart(): void {
    this.agreed = null;
  }

  raise(lead: Lead): void {
    this.leads.set(lead.project_id, [...(this.leads.get(lead.project_id) ?? []), lead]);
  }

  /** The project's map, made empty on first use. */
  map(projectId: string): EngineMapState {
    let m = this.maps.get(projectId);
    if (!m) {
      m = {
        project_id: projectId,
        map_version: 0,
        derivation: null,
        screens: [],
        transitions: [],
        flows: [],
        open_uncertain_pairs: 0,
        active_claims: [],
        start_screen_id: null,
      };
      this.maps.set(projectId, m);
    }
    return m;
  }

  paths(): string[] {
    return this.requests.map((r) => `${r.method} ${r.path}`);
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const prefix = new URL(this.baseUrl).pathname.replace(/\/+$/, '') + ENGINE_API_PREFIX;
    if (u.origin !== new URL(this.baseUrl).origin || !u.pathname.startsWith(prefix)) throw new TypeError(`fetch failed: ${url}`);
    const path = u.pathname.slice(prefix.length);
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    this.requests.push({ method: init.method ?? 'GET', path: path + u.search, headers, body });

    if (this.slowMs && this.failOn.test(path)) {
      const ms = this.slowMs;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }
    if (this.failOn.test(path) && this.failures.length) {
      const f = this.failures.shift()!;
      if (f === 'network') throw new TypeError('fetch failed: ECONNREFUSED');
      if (f === 'hang')
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      if (f === 'garbage') return new Response('<html>proxy error</html>', { status: 200 });
      return json(
        f.status,
        { error: { code: f.code ?? (f.status >= 500 ? 'internal' : 'bad_request'), message: 'scripted failure' } },
        f.retryAfter !== undefined ? { 'retry-after': String(f.retryAfter) } : {},
      );
    }
    if (headers.authorization !== `Bearer ${this.token}`) return json(401, { error: { code: 'unauthorized', message: 'bad token' } });

    if (path === '/hello' && init.method === 'POST') {
      const h = EngineHello.parse(body);
      const common = h.supported_versions.filter((v) => this.versions.includes(v));
      if (!common.length)
        return json(400, { error: { code: 'version_unsupported', message: 'no common version', supported_versions: this.versions } });
      this.agreed = Math.max(...common);
      return json(200, {
        contract_version: this.agreed,
        supported_versions: this.versions,
        engine_version: this.engineVersion,
        capabilities: this.capabilities,
      });
    }
    if (this.agreed === null || headers[ENGINE_CONTRACT_HEADER] !== String(this.agreed))
      return json(400, { error: { code: 'version_unsupported', message: 'say hello first', supported_versions: this.versions } });

    if (path === '/health')
      return json(200, {
        status: this.status,
        contract_version: this.agreed,
        engine_version: this.engineVersion,
        detail: `${this.facts.size} facts`,
        checked_at: new Date(0).toISOString(),
        ...(this.components ? { components: this.components } : {}),
      });
    if (path === '/usage' && this.capabilities.includes('usage')) {
      const q = u.searchParams;
      const call = { project_id: q.get('project_id') ?? '', from: q.get('from') ?? '', to: q.get('to') ?? '' };
      this.usageCalls.push(call);
      return json(200, { ...call, perception: this.usage.get(call.project_id) ?? { cpu_ms: 0, frames: 0 } });
    }
    if (path === '/facts' && init.method === 'POST') {
      const req = IngestFactsRequest.parse(body);
      this.batches.push(req.facts.map((f) => f.id));
      const bad = req.facts.find((f) => this.refuseFact(f));
      if (bad) return json(400, { error: { code: 'bad_request', message: `fact ${bad.id} is not valid` } });
      let accepted = 0;
      for (const f of req.facts)
        if (!this.facts.has(f.id)) {
          this.facts.set(f.id, f);
          accepted++;
        }
      return json(200, { accepted, duplicates: req.facts.length - accepted });
    }
    if (path === '/leads') {
      const project = u.searchParams.get('project_id')!;
      const from = Number(u.searchParams.get('cursor') ?? 0);
      const limit = Number(u.searchParams.get('limit') ?? 100);
      const all = this.leads.get(project) ?? [];
      const items = all.slice(from, from + limit);
      const end = from + items.length;
      return json(200, { items, page: { next_cursor: String(end) } });
    }
    if (path === '/plans' && init.method === 'POST') {
      const req = CreatePlanRequest.parse(body);
      if (!this.planFor) return json(503, { error: { code: 'unavailable', message: 'no planner' } });
      if (!req.limits.deadline_at && !this.capabilities.includes('plan_deadline'))
        return json(400, { error: { code: 'bad_request', message: 'limits.deadline_at is required' } });
      // plan_deadline: the engine sets the deadline the request left out.
      const deadline_at = req.limits.deadline_at ?? new Date(Date.parse(this.now()) + this.planDeadlineMs).toISOString();
      const plan = this.planFor({ ...req, limits: { ...req.limits, deadline_at } }, this.plans.size);
      this.plans.set(plan.id, { req, plan, attempts: [], rounds: [] });
      return json(201, plan);
    }
    const polled = /^\/plans\/([^/]+)\/rounds\/(\d+)$/.exec(path);
    if (polled && init.method === 'GET') {
      const key = `${decodeURIComponent(polled[1]!)}/${polled[2]}`;
      const j = this.judging.get(key);
      if (!j) return json(404, { error: { code: 'not_found', message: 'no such round' } });
      if (--j.polls > 0) return json(200, { next: 'judging', poll_after_ms: this.pollAfterMs });
      this.judging.delete(key);
      return json(200, j.next);
    }
    const m = /^\/plans\/([^/]+)\/(attempts|rounds|report)$/.exec(path);
    if (m) {
      const p = this.plans.get(decodeURIComponent(m[1]!));
      if (!p) return json(404, { error: { code: 'not_found', message: 'no such plan' } });
      if (m[2] === 'attempts') {
        p.attempts.push(VerifyAttempt.parse(body));
        return json(200, { ok: true });
      }
      if (m[2] === 'rounds') {
        const r = RoundEndedRequest.parse(body);
        p.rounds.push(r);
        const next = this.nextFor?.(p.plan.id, r);
        if (!next) return json(409, { error: { code: 'conflict', message: 'no next step scripted' } });
        if (next.next === 'done') this.reports.set(p.plan.id, next.report);
        if (r.accept_judging && this.capabilities.includes('round_status') && this.judgingPolls > 0) {
          this.judging.set(`${p.plan.id}/${r.strategy}`, { polls: this.judgingPolls, next });
          return json(200, { next: 'judging', poll_after_ms: this.pollAfterMs });
        }
        return json(200, next);
      }
      const rep = this.reports.get(p.plan.id);
      return rep ? json(200, rep) : json(404, { error: { code: 'not_found', message: 'no report yet' } });
    }
    return (
      this.mapRoute(init.method ?? 'GET', path, u, body) ??
      this.viewRoute(init.method ?? 'GET', path) ??
      json(404, { error: { code: 'not_found', message: `no route ${path}` } })
    );
  };

  private viewRoute(method: string, path: string): Response | null {
    if (method !== 'GET') return null;
    const missing = (what: string) => json(404, { error: { code: 'not_found', message: `no ${what}` } });
    const effects = /^\/sessions\/([^/]+)\/effects$/.exec(path);
    if (effects) return json(200, { items: this.effects.get(decodeURIComponent(effects[1]!)) ?? [] });
    const elements = /^\/map\/screens\/([^/]+)\/elements$/.exec(path);
    if (elements) {
      const screenId = decodeURIComponent(elements[1]!);
      return json(200, { screen_id: screenId, items: this.elements.get(screenId) ?? [] });
    }
    const element = /^\/map\/elements\/([^/]+)$/.exec(path);
    if (element) {
      const d = this.elementDetails.get(decodeURIComponent(element[1]!));
      return d ? json(200, d) : missing('element');
    }
    const revisits = /^\/map\/screens\/([^/]+)\/revisits$/.exec(path);
    if (revisits) {
      const screenId = decodeURIComponent(revisits[1]!);
      return json(200, { screen_id: screenId, items: (this.revisits.get(screenId) ?? []).map((r) => r.summary) });
    }
    const revisit = /^\/map\/screens\/([^/]+)\/revisits\/([^/]+)$/.exec(path);
    if (revisit) {
      const hit = this.revisits.get(decodeURIComponent(revisit[1]!))?.find((r) => r.revisit.id === decodeURIComponent(revisit[2]!));
      return hit ? json(200, hit.revisit) : missing('revisit');
    }
    return null;
  }

  private mapRoute(method: string, path: string, u: URL, body: unknown): Response | null {
    if (path === '/map/snapshot') return json(200, this.map(u.searchParams.get('project_id')!));
    if (path === '/map/observations' && method === 'POST') {
      const { observation: o } = EngineIdentifyRequest.parse(body);
      const m = this.map(o.project_id);
      const key = o.identity_key;
      const id = `scr_${createHash('sha256')
        .update(`${o.project_id}|${key.area}|${key.kind}|${key.overlay ?? ''}`)
        .digest('hex')
        .slice(0, 32)}`;
      let screen = m.screens.find((s) => s.id === id);
      const known = !!screen;
      if (!screen) {
        screen = newScreen(id, o.project_id, o.id, key, o.captured_at);
        m.screens.push(screen);
        m.start_screen_id ??= id;
      }
      if (!this.identified.has(o.id)) {
        screen.visit_count++;
        screen.observation_count++;
        screen.last_seen_at = o.captured_at;
        m.map_version++;
      }
      this.identified.set(o.id, id);
      return json(200, {
        outcome: known ? 'matched' : 'new',
        screen: { screen_id: id, name: screen.name, visits: screen.visit_count },
        similarity: known ? 1 : null,
        candidates: [],
        unexpected: false,
      });
    }
    if (path === '/map/steering' && method === 'POST') {
      const req = EngineSteeringRequest.parse(body);
      return json(200, { items: (this.steer.get(req.project_id) ?? []).slice(0, req.limit) });
    }
    if (path === '/map/find-screen' && method === 'POST') {
      const req = EngineFindScreenRequest.parse(body);
      const q = req.query.toLowerCase();
      const matches = this.map(req.project_id)
        .screens.filter((s) => s.name.toLowerCase().includes(q))
        .slice(0, req.limit)
        .map((s) => ({
          screen_id: s.id,
          name: s.name,
          area: s.identity_key.area,
          kind: s.identity_key.kind,
          visits: s.visit_count,
          last_seen_at: s.last_seen_at,
          has_unseen_scroll: false,
          claimed_by_other: false,
          score: 1,
        }));
      return json(200, { matches });
    }
    if (path === '/map/broken-edges' && method === 'POST') {
      const e = RouteEdgeBroken.parse(body);
      this.broken.set(e.id, e);
      return json(200, { recorded: true });
    }
    if (path === '/ruleset' && method === 'GET') return json(200, { rules: this.shippedRules });
    if (path === '/ruleset/settings' && method === 'PUT') {
      const req = RulesetSettings.parse(body);
      const held = this.rulesets.get(req.project_id);
      // An older version is ignored: the answer carries the version held.
      if (!held || held.version <= req.version) this.rulesets.set(req.project_id, req);
      return json(200, { project_id: req.project_id, version: this.rulesets.get(req.project_id)!.version });
    }
    if (path === '/ruleset/test' && method === 'POST') return json(200, this.testFor(RuleTestRequest.parse(body)));
    const promote = /^\/leads\/([^/]+)\/promote$/.exec(path);
    if (promote && method === 'POST') {
      const req = PromoteLeadRequest.parse(body);
      const id = decodeURIComponent(promote[1]!);
      const feed = this.leads.get(req.project_id) ?? [];
      const lead = [...feed].reverse().find((l) => l.id === id);
      if (!lead) return json(404, { error: { code: 'not_found', message: `no lead ${id}` } });
      if (leadKind(lead) !== 'warning') return json(400, { error: { code: 'bad_request', message: 'only a warning is promoted' } });
      const promoted = Lead.parse({ ...lead, status: 'promoted', promoted_at: new Date(0).toISOString() });
      this.raise(promoted);
      return json(200, promoted);
    }
    const dismiss = /^\/leads\/([^/]+)\/dismiss$/.exec(path);
    if (dismiss && method === 'POST') {
      const req = DismissLeadRequest.parse(body);
      const id = decodeURIComponent(dismiss[1]!);
      const lead = [...(this.leads.get(req.project_id) ?? [])].reverse().find((l) => l.id === id);
      if (!lead) return json(404, { error: { code: 'not_found', message: `no lead ${id}` } });
      if (leadKind(lead) !== 'warning') return json(400, { error: { code: 'bad_request', message: 'only a warning is dismissed' } });
      if (lead.status === 'promoted') return json(409, { error: { code: 'conflict', message: 'the warning is promoted' } });
      if (lead.status === 'dismissed') return json(200, lead);
      const dismissed = Lead.parse({ ...lead, status: 'dismissed' });
      this.raise(dismissed);
      return json(200, dismissed);
    }
    return null;
  }
}

function newScreen(id: string, projectId: string, observationId: string, key: Screen['identity_key'], at: string): Screen {
  return {
    id,
    project_id: projectId,
    name: [key.area, key.kind, key.overlay].filter(Boolean).join(' › '),
    name_source: 'auto',
    identity_key: key,
    canonical_observation_id: observationId,
    canonical_text: `${key.area} ${key.kind}`,
    thumbnail: null,
    visit_count: 0,
    observation_count: 0,
    first_seen_at: at,
    last_seen_at: at,
    regions_seen: [],
    has_unseen_scroll: false,
    seed_only: false,
    changed_in_build: null,
    derivation_id: 'drv_engine1',
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
