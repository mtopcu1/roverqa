// The engine's record routes over HTTP (docs/reference/engine-contract.md), for the engine adapter of the checker
// seam. One request per call: no retry and no fallback, because the adapter answers unknown and its caller asks
// again on its own schedule. The contract version comes from the engine client's hello, so both agree on one.
import {
  ENGINE_CONTRACT_HEADER,
  ENGINE_MAP_ROUTES_V2,
  ENGINE_ROUTES_V2,
  EngineError,
  type EngineSettings,
  errorMessage,
  LeadPageV2,
  MapSnapshotV2,
  speaksRecords,
  Targets,
  type TargetsRequest,
  VerdictAnswer,
  VerifyPlanV2,
} from '@roverqa/shared';
import type { z } from 'zod';
import { codeOfStatus, EngineCallError, type EngineFetch } from '../engine/client.js';
import type { EngineCalls } from './engine.js';

export interface EngineHttpDeps {
  /** Read on every call, like the engine client does. */
  settings: () => EngineSettings;
  resolveToken: (ref: string) => string | null;
  fetch: EngineFetch;
  /** The contract agreed with the engine (EngineClient.hello). */
  hello: () => Promise<{ contract_version: number }>;
  /** One request's timeout. Default 10 s. */
  timeoutMs?: number;
}

type OperationId = (typeof ENGINE_ROUTES_V2)[number]['operationId'] | (typeof ENGINE_MAP_ROUTES_V2)[number]['operationId'];

/** The path of a route by its operation id, so a path is written once, in the contract. */
function pathOf(operationId: OperationId, params: Record<string, string> = {}): string {
  const route = [...ENGINE_ROUTES_V2, ...ENGINE_MAP_ROUTES_V2].find((r) => r.operationId === operationId);
  if (!route) throw new Error(`no engine route ${operationId}`);
  return route.path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(params[name] ?? ''));
}

/**
 * An answer that is not 2xx, as the error the checker reads: the code, message and details of the engine's error body
 * when it sent one (EngineError), else the code its status stands for. What it means for a check is decided in one
 * place, `engineUnknown` (checker/engine.ts).
 */
function errorOf(what: string, res: Response, text: string): EngineCallError {
  let body: EngineError | null = null;
  try {
    const parsed = EngineError.safeParse(JSON.parse(text));
    body = parsed.success ? parsed.data : null;
  } catch {
    body = null;
  }
  const code = body?.error.code ?? codeOfStatus(res.status);
  const message = body ? `${what}: HTTP ${res.status} ${code}: ${body.error.message}` : `${what}: HTTP ${res.status}`;
  return new EngineCallError(code, message, res.status, null, body?.error.details);
}

export class EngineHttp implements EngineCalls {
  constructor(private readonly d: EngineHttpDeps) {}

  targets(req: TargetsRequest): Promise<Targets> {
    return this.request('POST', pathOf('engineTargets'), req, Targets);
  }

  map(projectId: string): Promise<MapSnapshotV2> {
    return this.request(
      'GET',
      `${pathOf('engineMapSnapshotV2')}?${new URLSearchParams({ project_id: projectId })}`,
      undefined,
      MapSnapshotV2,
    );
  }

  leads(projectId: string, cursor: string | null, limit: number): Promise<LeadPageV2> {
    const q = new URLSearchParams({ project_id: projectId, limit: String(limit) });
    if (cursor) q.set('cursor', cursor);
    return this.request('GET', `${pathOf('engineListLeadsV2')}?${q}`, undefined, LeadPageV2);
  }

  verifyLead(projectId: string, leadId: string): Promise<VerifyPlanV2> {
    return this.request('POST', pathOf('engineVerifyLead', { lead_id: leadId }), { project_id: projectId }, VerifyPlanV2);
  }

  verdict(planId: string): Promise<VerdictAnswer> {
    return this.request('GET', pathOf('engineGetVerdict', { plan_id: planId }), undefined, VerdictAnswer);
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    const s = this.d.settings();
    if (!s.enabled || !s.url || !s.token_ref) throw new EngineCallError('disabled', 'the engine is disabled in the config of control');
    const token = this.d.resolveToken(s.token_ref);
    if (!token) throw new EngineCallError('no_token', `the engine token ${s.token_ref} is not set`);
    const { contract_version } = await this.d.hello();
    if (!speaksRecords(contract_version))
      throw new EngineCallError('version_unsupported', `the engine agreed on contract ${contract_version}, which has no record routes`);
    const what = `${method} ${path.split('?')[0]}`;
    const timeoutMs = this.d.timeoutMs ?? 10_000;
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.d.fetch(`${s.url.replace(/\/+$/, '')}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          [ENGINE_CONTRACT_HEADER]: String(contract_version),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal,
        redirect: 'error',
      });
      text = await res.text();
    } catch (e) {
      if (signal.aborted) throw new EngineCallError('timeout', `${what}: no answer within ${timeoutMs} ms`);
      throw new EngineCallError('network', `${what}: ${errorMessage(e)}`);
    }
    if (!res.ok) throw errorOf(what, res, text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new EngineCallError('bad_response', `${what}: the answer is not JSON`, res.status);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new EngineCallError('bad_response', `${what}: the answer does not match the contract`, res.status);
    return parsed.data;
  }
}
