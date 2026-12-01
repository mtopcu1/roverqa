// An engine in memory, served through a fetch function, or over HTTP on 127.0.0.1 (`listen`): it speaks the engine
// contract (packages/shared/src/engine/routes.ts), checks the bearer token and the contract header, keeps the facts it
// got and serves leads a test puts in. Tests script failures with `fail` (status codes, network errors, hangs).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  ActionFact,
  CreatePlanRequest,
  ENGINE_API_PREFIX,
  ENGINE_CONTRACT_HEADER,
  type EngineHealthState,
  EngineHello,
  IngestFactsRequest,
  Lead,
  RoundEndedRequest,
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
  capabilities = ['action_facts', 'leads', 'verify_plans', 'verify_reports', 'something_newer'];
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
  /** Facts the engine refuses as invalid (the whole batch gets bad_request). */
  refuseFact: (f: ActionFact) => boolean = () => false;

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
      });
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
      const plan = this.planFor(req, this.plans.size);
      this.plans.set(plan.id, { req, plan, attempts: [], rounds: [] });
      return json(201, plan);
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
        return json(200, next);
      }
      const rep = this.reports.get(p.plan.id);
      return rep ? json(200, rep) : json(404, { error: { code: 'not_found', message: 'no report yet' } });
    }
    return json(404, { error: { code: 'not_found', message: `no route ${path}` } });
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
