// Typed API client built from the contract's route table (`API_ROUTES`). Both the HTTP client (real control) and the
// fixture adapter implement the same `Api` interface, so views never know which one they talk to.
import { type ApiBody, ApiError, type ApiResponse, type ApiRoute, getRoute, LiveEvent, type OperationId } from '@roverqa/shared';
import type { z } from 'zod';

type RouteOf<O extends OperationId> = Extract<ApiRoute, { operationId: O }>;
export type ApiParams<O extends OperationId> = RouteOf<O> extends { params: infer P extends z.ZodType } ? z.input<P> : never;
export type ApiQuery<O extends OperationId> = RouteOf<O> extends { query: infer Q extends z.ZodType } ? Partial<z.output<Q>> : never;

export interface CallArgs<O extends OperationId> {
  params?: ApiParams<O>;
  query?: ApiQuery<O>;
  body?: ApiBody<O>;
}

export type Unsubscribe = () => void;

export interface Api {
  readonly mode: 'api' | 'fixtures';
  call<O extends OperationId>(op: O, args?: CallArgs<O>): Promise<ApiResponse<O>>;
  /** URL of a blob (screenshot, crop) by its sha256. */
  blobUrl(sha256: string): string;
  /** Live feed: one subscription per project. */
  subscribe(projectId: string, onEvent: (e: LiveEvent) => void): Unsubscribe;
  /** Current time in ms. Real time against control; the replay clock in fixture mode. */
  now(): number;
  /** State of the live feed (HTTP mode only): open, reconnecting, down until the next retry, or signed out. */
  liveStatus?: LiveStatusStore;
}

/**
 * `connecting`: the first connect, or the browser's own retry after a drop. `down`: the feed closed for good (a proxy
 * error, control restarting) and is retried in `retry_in_ms`. `signed_out`: closed because the session ended.
 */
export interface LiveStatus {
  state: 'connecting' | 'open' | 'down' | 'signed_out';
  retry_in_ms: number | null;
}

export interface LiveStatusStore {
  get(): LiveStatus;
  subscribe(listener: (s: LiveStatus) => void): () => void;
}

function liveStatusStore(): LiveStatusStore & { set(s: LiveStatus): void } {
  let cur: LiveStatus = { state: 'connecting', retry_in_ms: null };
  const listeners = new Set<(s: LiveStatus) => void>();
  return {
    get: () => cur,
    set(s) {
      if (s.state === cur.state && s.retry_in_ms === cur.retry_in_ms) return;
      cur = s;
      for (const l of listeners) l(s);
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

/** Reconnect delays after the feed closed for good: 1 s, doubling, at most 30 s. */
export const LIVE_RETRY_MS = { first: 1000, max: 30_000 };

/** A field control rejected: its dotted path in the request body and why (`details` of a 400 "validation failed"). */
export interface FieldError {
  path: string;
  message: string;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiError['error']['code'] | 'network',
    message: string,
    /** Field-level errors from control; the message lists them too, so every form shows them. */
    readonly fields: FieldError[] = [],
  ) {
    super(fields.length ? `${message}: ${fields.map((f) => (f.path ? `${f.path}: ${f.message}` : f.message)).join('; ')}` : message);
    this.name = 'ApiRequestError';
  }
}

/** The `{path, message}` entries of an error's `details`; anything else is ignored. */
export function fieldErrors(details: unknown): FieldError[] {
  if (!Array.isArray(details)) return [];
  return details.flatMap((d) =>
    d && typeof d === 'object' && typeof (d as FieldError).message === 'string'
      ? [{ path: typeof (d as FieldError).path === 'string' ? (d as FieldError).path : '', message: (d as FieldError).message }]
      : [],
  );
}

/** Fill `{name}` placeholders of an OpenAPI-style path. Throws on a missing parameter. */
export function buildPath(path: string, params: Record<string, unknown> | undefined): string {
  return path.replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = params?.[k];
    if (v === undefined || v === null || v === '') throw new Error(`missing path parameter ${k} for ${path}`);
    return encodeURIComponent(String(v));
  });
}

/** Query string from defined values only, in a stable (sorted) order. Empty string when nothing is set. */
export function buildQuery(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const entries = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return '';
  return `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}`;
}

export const LIVE_EVENT_TYPES = [
  'step.created',
  'run.updated',
  'job.updated',
  'finding.updated',
  'agent.updated',
  'map.updated',
  'usage.recorded',
  'health.updated',
  'usage.cap',
  'pipeline.updated',
  'host.updated',
] as const satisfies readonly LiveEvent['type'][];

export interface HttpApiOptions {
  /** Origin of control, '' for same origin (served by control, or the Vite dev proxy). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Validate every JSON response with the contract's zod schema (default true). */
  validate?: boolean;
  eventSource?: (url: string) => EventSource;
}

export function createHttpApi(opts: HttpApiOptions = {}): Api {
  const base = opts.baseUrl ?? '';
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const validate = opts.validate ?? true;
  const live = liveStatusStore();

  return {
    mode: 'api',
    async call(op, args = {}) {
      const route = getRoute(op);
      const url = base + buildPath(route.path, args.params as Record<string, unknown>) + buildQuery(args.query as Record<string, unknown>);
      let res: Response;
      try {
        res = await doFetch(url, {
          method: route.method.toUpperCase(),
          credentials: 'same-origin',
          headers:
            args.body !== undefined ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
          body: args.body !== undefined ? JSON.stringify(args.body) : undefined,
        });
      } catch (e) {
        throw new ApiRequestError(0, 'network', `Cannot reach control: ${(e as Error).message}`);
      }
      const text = await res.text();
      const json: unknown = text ? safeJson(text) : null;
      if (!res.ok) {
        const parsed = ApiError.safeParse(json);
        if (parsed.success) {
          const { code, message, details } = parsed.data.error;
          throw new ApiRequestError(res.status, code, message, fieldErrors(details));
        }
        throw new ApiRequestError(res.status, res.status === 401 ? 'unauthorized' : 'internal', `${op} failed with HTTP ${res.status}`);
      }
      const schema = route.response as z.ZodType | null;
      if (!schema || !validate) return json as ApiResponse<typeof op>;
      const parsed = schema.safeParse(json);
      if (!parsed.success)
        throw new ApiRequestError(res.status, 'internal', `${op}: response does not match the contract: ${parsed.error.message}`);
      return parsed.data as ApiResponse<typeof op>;
    },
    blobUrl: (sha256) => `${base}/api/v1/blobs/${sha256}`,
    subscribe(projectId, onEvent) {
      const url = base + buildPath(getRoute('streamEvents').path, { project_id: projectId });
      const handler = (m: MessageEvent) => {
        const parsed = LiveEvent.safeParse(safeJson(m.data));
        if (parsed.success) onEvent(parsed.data);
      };
      let es: EventSource;
      let stopped = false;
      let retry: ReturnType<typeof setTimeout> | null = null;
      let delay = LIVE_RETRY_MS.first;
      // An EventSource that gets a non-200 (401 after the session ended, 502 from a proxy) closes for good and never
      // retries by itself. Find out why: signed out → say so (the sign-in comes back); otherwise retry with backoff.
      const closedForGood = async () => {
        let signedOut = false;
        try {
          signedOut = (await doFetch(`${base}${getRoute('getMe').path}`, { credentials: 'same-origin' })).status === 401;
        } catch {
          // control unreachable: retry like any other drop
        }
        if (stopped) return;
        if (signedOut) return live.set({ state: 'signed_out', retry_in_ms: null });
        live.set({ state: 'down', retry_in_ms: delay });
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, LIVE_RETRY_MS.max);
      };
      const connect = () => {
        retry = null;
        live.set({ state: 'connecting', retry_in_ms: null });
        es = opts.eventSource ? opts.eventSource(url) : new EventSource(url, { withCredentials: true });
        for (const t of LIVE_EVENT_TYPES) es.addEventListener(t, handler as EventListener);
        es.onmessage = handler;
        es.onopen = () => {
          delay = LIVE_RETRY_MS.first;
          live.set({ state: 'open', retry_in_ms: null });
        };
        es.onerror = () => {
          if (es.readyState !== 2) return live.set({ state: 'connecting', retry_in_ms: null }); // the browser retries
          es.close();
          void closedForGood();
        };
      };
      connect();
      return () => {
        stopped = true;
        if (retry) clearTimeout(retry);
        es.close();
      };
    },
    liveStatus: live,
    now: () => Date.now(),
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
