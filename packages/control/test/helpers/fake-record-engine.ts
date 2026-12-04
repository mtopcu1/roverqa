// An engine that speaks the records contract, in memory, for tests of what control does with its answers. The hello
// and every older route are the FakeEngine's; the record routes are answered here from what the test put in. `down`
// makes every request fail like an engine that is not there.
import {
  ENGINE_API_PREFIX_V2,
  type IngestRecord,
  IngestRecordsRequest,
  type LeadV2,
  type MapSnapshotV2,
  type Targets,
  TargetsRequest,
  type UnknownReason,
  type VerdictAnswer,
  type VerifyPlanV2,
} from '@roverqa/shared';
import { FakeEngine } from './fake-engine.js';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export class FakeRecordEngine {
  /** Hello, health and the older routes. */
  readonly v1 = new FakeEngine();
  /** True: no request gets an answer. */
  down = false;
  /** Leads per project, in raise order; the cursor is the index after the last one served. */
  leads = new Map<string, LeadV2[]>();
  /** The plan the engine answers a verify request with, per lead. A lead without one is not known to the engine. */
  plans = new Map<string, VerifyPlanV2>();
  /** Leads the engine cannot check: a verify request is refused (409) with this reason in the error's details. */
  refusals = new Map<string, { reason: UnknownReason; detail?: string }>();
  /** When set, every record route answers this status with an error body: an engine that is broken, not gone. */
  failWith: number | null = null;
  /** The verdict per plan; a plan without one is not judged yet. */
  verdicts = new Map<string, VerdictAnswer>();
  /** The targets answer per project; default: nothing left. */
  targets = new Map<string, Targets>();
  maps = new Map<string, MapSnapshotV2>();
  /** Every record received, in arrival order, and the batches they came in. */
  records: IngestRecord[] = [];
  batches: IngestRecord[][] = [];
  /** Every record route request: `METHOD path`. */
  calls: string[] = [];
  targetRequests: TargetsRequest[] = [];

  get baseUrl(): string {
    return this.v1.baseUrl;
  }
  get token(): string {
    return this.v1.token;
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (this.down) throw new TypeError('fetch failed: ECONNREFUSED');
    const u = new URL(url);
    const prefix = new URL(this.baseUrl).pathname.replace(/\/+$/, '') + ENGINE_API_PREFIX_V2;
    if (!u.pathname.startsWith(prefix)) return this.v1.fetch(url, init);
    const path = u.pathname.slice(prefix.length);
    const method = init.method ?? 'GET';
    this.calls.push(`${method} ${path}`);
    const headers = new Headers(init.headers);
    if (headers.get('authorization') !== `Bearer ${this.token}`)
      return json(401, { error: { code: 'unauthorized', message: 'bad token' } });
    if (this.failWith !== null) return json(this.failWith, { error: { code: 'internal', message: `HTTP ${this.failWith} from the fake` } });
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const project = u.searchParams.get('project_id') ?? '';
    return this.answer(method, path, body, project, u.searchParams);
  };

  private answer(method: string, path: string, body: unknown, project: string, q: URLSearchParams): Response {
    if (method === 'POST' && path === '/records') {
      const batch = IngestRecordsRequest.parse(body).records;
      this.batches.push(batch);
      const known = new Set(this.records.map((r) => `${r.record_no}:${JSON.stringify(r.record)}`));
      const fresh = batch.filter((r) => !known.has(`${r.record_no}:${JSON.stringify(r.record)}`));
      this.records.push(...fresh);
      return json(200, { accepted: fresh.length, duplicates: batch.length - fresh.length, start_screens: [] });
    }
    if (method === 'GET' && path === '/leads') {
      const all = this.leads.get(project) ?? [];
      const from = Number(q.get('cursor') ?? 0);
      const limit = Number(q.get('limit') ?? 100);
      const items = all.slice(from, from + limit);
      const next = from + items.length;
      return json(200, { items, ...(next < all.length ? { next_cursor: String(next) } : {}) });
    }
    const verify = /^\/leads\/([^/]+)\/verify$/.exec(path);
    if (method === 'POST' && verify) {
      const leadId = decodeURIComponent(verify[1] ?? '');
      const refused = this.refusals.get(leadId);
      if (refused) return json(409, { error: { code: 'conflict', message: `the lead ${leadId} cannot be verified`, details: refused } });
      const plan = this.plans.get(leadId);
      return plan ? json(201, plan) : json(404, { error: { code: 'not_found', message: 'no such lead' } });
    }
    const verdict = /^\/plans\/([^/]+)\/verdict$/.exec(path);
    if (method === 'GET' && verdict) {
      const v = this.verdicts.get(decodeURIComponent(verdict[1] ?? ''));
      return json(200, v ?? { known: false, reason: 'evidence_missing', detail: 'no attempt is judged yet' });
    }
    if (method === 'POST' && path === '/targets') {
      const req = TargetsRequest.parse(body);
      this.targetRequests.push(req);
      return json(200, this.targets.get(req.project_id) ?? { known: true, value: [], confidence: 1, source: 'map' });
    }
    if (method === 'GET' && path === '/map') {
      return json(200, this.maps.get(project) ?? { screens: [], edges: [], start: { known: false, reason: 'no_prior' } });
    }
    return json(404, { error: { code: 'not_found', message: `no route ${method} ${path}` } });
  }
}

/** The config of control for this engine. */
export function recordEngineConfig(engine: FakeRecordEngine) {
  return { engine: { enabled: true, url: engine.baseUrl, token_ref: 'env:ROVERQA_TEST_ENGINE_TOKEN' } };
}
