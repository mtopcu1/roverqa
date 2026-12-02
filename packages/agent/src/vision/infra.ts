// Typed infrastructure errors (docs/reference/infra-errors.md): a model service that refused or didn't answer becomes
// an InfraError with its kind and the provider's own words, never "couldn't find the element" or a broken path. One
// classifier for every caller: Rover's vision client, Midscene's model calls (hands/vision-guard.ts) and the brain.
import {
  INFRA_MESSAGE_MAX,
  type InfraError,
  type InfraErrorKind,
  type InfraService,
  infraErrorLine,
  infraUnknown,
  type Unknown,
  type UnknownInfra,
  unknown,
} from '@roverqa/shared';
import { nowIso } from '../util/ids.js';

/** An error that carries its InfraError: thrown by the vision client, found again by `infraOf`. */
export class InfraFailure extends Error {
  constructor(
    readonly infra: InfraError,
    options?: { cause?: unknown },
  ) {
    super(infraErrorLine(infra), options);
    this.name = 'InfraFailure';
  }
}

/** `x[key]` of an object of unknown shape (an SDK error, a parsed body); undefined when it isn't there. */
export function field(x: unknown, key: string): unknown {
  return typeof x === 'object' && x !== null && key in x ? Reflect.get(x, key) : undefined;
}

/** The InfraError an error carries, on itself or anywhere down its `cause` chain; null when none. */
export function infraOf(e: unknown): InfraError | null {
  for (let x = e, depth = 0; x && typeof x === 'object' && depth < 8; x = field(x, 'cause'), depth++) {
    if (x instanceof InfraFailure) return x.infra;
  }
  return null;
}

/** Key-shaped strings (bearer tokens, `sk-…` keys) never leave the agent in a provider message. */
function maskKeys(s: string): string {
  return s.replace(/\b(Bearer\s+)\S+/gi, '$1***').replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '$1-***');
}

/** What the provider said, from an error body: `{error:{message}}`, `{error:"…"}`, `{message}` or the text itself. */
export function providerMessage(body: string): string {
  let said = body;
  try {
    const j: unknown = JSON.parse(body);
    const error = field(j, 'error');
    const m = typeof error === 'string' ? error : (field(error, 'message') ?? field(j, 'message'));
    if (typeof m === 'string' && m.trim()) said = m;
  } catch {
    // Not JSON: the text as it is.
  }
  return maskKeys(said.replace(/\s+/g, ' ').trim()).slice(0, INFRA_MESSAGE_MAX);
}

/** Words providers use for an empty balance or a spent quota, whatever status they answer it with. */
const BUDGET_WORDS = /\b(credits?|quota|balance|billing|insufficient|spend(ing)? limit|key limit|payment|usage limit)\b/i;

/**
 * The kind of an HTTP refusal; null for an answer that isn't one (a 400 for a bad request is the caller's bug).
 * - 402 → budget; 401 → auth; 403 → budget when it speaks of credits or a limit (a key's spending cap), else auth.
 * - 429 → budget when it speaks of quota or credits (a spent quota), else rate_limit.
 * - 408 → timeout; 5xx → server.
 */
export function kindOfHttp(status: number, message: string): InfraErrorKind | null {
  if (status === 402) return 'budget';
  if (status === 401) return 'auth';
  if (status === 403) return BUDGET_WORDS.test(message) ? 'budget' : 'auth';
  if (status === 429) return BUDGET_WORDS.test(message) ? 'budget' : 'rate_limit';
  if (status === 408) return 'timeout';
  if (status >= 500 && status <= 599) return 'server';
  return null;
}

export interface InfraSource {
  service: InfraService;
  /** The vision endpoint id, or the brain model. */
  endpoint: string | null;
}

/** An HTTP answer as an InfraError; null when the status is no refusal. */
export function infraFromHttp(src: InfraSource, status: number, body: string): InfraError | null {
  const said = providerMessage(body);
  const kind = kindOfHttp(status, said);
  if (!kind) return null;
  return { service: src.service, kind, http_status: status, provider_message: said, endpoint: src.endpoint, retry_at: null, at: nowIso() };
}

/** An InfraError of a kind without an HTTP status (timeout, network, an answer without a result). */
export function infraError(src: InfraSource, kind: InfraErrorKind, message: string, httpStatus: number | null = null): InfraError {
  return {
    service: src.service,
    kind,
    http_status: httpStatus,
    provider_message: maskKeys(message.replace(/\s+/g, ' ').trim()).slice(0, INFRA_MESSAGE_MAX),
    endpoint: src.endpoint,
    retry_at: null,
    at: nowIso(),
  };
}

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_SOCKET',
]);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'AI_CALL_HARD_TIMEOUT']);
const TIMEOUT_NAMES = new Set(['TimeoutError', 'AIRequestTimeoutError', 'APIConnectionTimeoutError']);

/**
 * A thrown error as an InfraError, or null when it says nothing about the service (a parse error, our own stop):
 * an InfraFailure as it is; an SDK error with an HTTP `status` (the OpenAI SDK's APIError); a timeout; a refused or
 * dropped connection. Walks the `cause` chain.
 */
export function infraFromThrown(src: InfraSource, e: unknown): InfraError | null {
  const carried = infraOf(e);
  if (carried) return carried;
  for (let x = e, depth = 0; x && typeof x === 'object' && depth < 8; x = (x as { cause?: unknown }).cause, depth++) {
    const o = x as { name?: unknown; status?: unknown; code?: unknown; message?: unknown; error?: unknown };
    const message = typeof o.message === 'string' ? o.message : '';
    if (typeof o.status === 'number' && o.status >= 400) {
      const body = o.error && typeof o.error === 'object' ? JSON.stringify({ error: o.error }) : message;
      const hit = infraFromHttp(src, o.status, body);
      if (hit) return hit;
    }
    if (TIMEOUT_NAMES.has(String(o.name)) || TIMEOUT_CODES.has(String(o.code)))
      return infraError(src, 'timeout', message || 'no answer in time');
    if (NETWORK_CODES.has(String(o.code)) || String(o.name) === 'APIConnectionError' || /^fetch failed$/i.test(message))
      return infraError(src, 'network', message || String(o.code));
  }
  return null;
}

/** How a service failed, as records say it: out of budget, a refused key and a timeout keep their name; the rest is an outage. */
const UNKNOWN_KIND: Record<InfraErrorKind, UnknownInfra['kind']> = {
  budget: 'budget',
  auth: 'auth',
  timeout: 'timeout',
  rate_limit: 'outage',
  server: 'outage',
  network: 'outage',
};

/**
 * Why something is unknown when a service failed (docs/reference/engine-contract.md): the service and how it failed.
 * The app under test is no model service: an app that failed is an unhealthy app.
 */
export function unknownFromInfra(e: Pick<InfraError, 'service' | 'kind'>, detail?: string): Unknown {
  if (e.service === 'app') return unknown('app_unhealthy', detail);
  return infraUnknown({ service: e.service, kind: UNKNOWN_KIND[e.kind] }, detail);
}
