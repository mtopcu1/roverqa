// An engine in memory, served through a fetch function: it speaks the hello, the health probe and the read routes
// control still calls beside the records (packages/shared/src/engine/routes.ts), and checks the bearer token and the
// contract header. Tests script failures with `failures` (status codes, network errors, hangs).
import { readFileSync } from 'node:fs';
import {
  type ActEffect,
  type ElementDetail,
  type ElementSummary,
  ENGINE_API_PREFIX,
  ENGINE_CONTRACT_HEADER,
  type EngineHealthState,
  EngineHello,
  type Revisit,
  type RevisitSummary,
  RulesetSettings,
  RuleTestRequest,
  type RuleTestResult,
  type ShippedRule,
} from '@roverqa/shared';

/** The contract's sample files (packages/shared/fixtures/engine/), read fresh every time. */
export const engineFixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../../shared/fixtures/engine/${name}.json`, import.meta.url), 'utf8'));

export type FakeFailure = { status: number; code?: string; retryAfter?: number } | 'network' | 'hang' | 'garbage';

export interface FakeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export class FakeEngine {
  token = 'engine-token-1';
  versions = [2];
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
  requests: FakeRequest[] = [];
  /** Failures to answer with, one per request, in order (only for paths matching `failOn`, default any). */
  failures: FakeFailure[] = [];
  failOn: RegExp = /./;
  /** The contract version agreed in the last hello; a request carrying another one gets version_unsupported. */
  agreed: number | null = null;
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

  /** Forgets the agreed version, as an engine does when it restarts. */
  restart(): void {
    this.agreed = null;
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
        detail: 'in memory',
        checked_at: new Date(0).toISOString(),
        ...(this.components ? { components: this.components } : {}),
      });
    if (path === '/usage' && this.capabilities.includes('usage')) {
      const q = u.searchParams;
      const call = { project_id: q.get('project_id') ?? '', from: q.get('from') ?? '', to: q.get('to') ?? '' };
      this.usageCalls.push(call);
      return json(200, { ...call, perception: this.usage.get(call.project_id) ?? { cpu_ms: 0, frames: 0 } });
    }
    return (
      this.rulesetRoute(init.method ?? 'GET', path, body) ??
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

  private rulesetRoute(method: string, path: string, body: unknown): Response | null {
    if (path === '/ruleset' && method === 'GET') return json(200, { rules: this.shippedRules });
    if (path === '/ruleset/settings' && method === 'PUT') {
      const req = RulesetSettings.parse(body);
      const held = this.rulesets.get(req.project_id);
      // An older version is ignored: the answer carries the version held.
      if (!held || held.version <= req.version) this.rulesets.set(req.project_id, req);
      return json(200, { project_id: req.project_id, version: this.rulesets.get(req.project_id)!.version });
    }
    if (path === '/ruleset/test' && method === 'POST') return json(200, this.testFor(RuleTestRequest.parse(body)));
    return null;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
