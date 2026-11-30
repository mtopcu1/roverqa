// Typed API client built from the contract's route table (`API_ROUTES`). Both the HTTP client (real control) and the
// fixture adapter implement the same `Api` interface, so views never know which one they talk to.
import {
  type ApiBody,
  ApiError,
  type ApiParams,
  type ApiQuery,
  type ApiResponse,
  errorMessage,
  getRoute,
  LIVE_EVENT_TYPES,
  LiveEvent,
  type OperationId,
} from '@roverqa/shared';
import type { z } from 'zod';

export type { ApiParams, ApiQuery } from '@roverqa/shared';

export interface CallArgs<O extends OperationId> {
  params?: ApiParams<O>;
  query?: ApiQuery<O>;
  body?: ApiBody<O>;
}

export type Unsubscribe = () => void;

export interface CallOptions {
  /** Aborts the request (TanStack Query passes one per fetch): a cancelled refetch frees its connection. */
  signal?: AbortSignal;
}

export interface Api {
  readonly mode: 'api' | 'fixtures';
  call<O extends OperationId>(op: O, args?: CallArgs<O>, opts?: CallOptions): Promise<ApiResponse<O>>;
  /** URL of a blob (screenshot, crop) by its sha256. */
  blobUrl(sha256: string): string;
  /**
   * Live feed: one subscription per project. Events sent while the feed was down are not replayed, so `onResync` is
   * called each time it comes back after a drop: cached views must be fetched again.
   */
  subscribe(
    projectId: string,
    onEvent: (e: LiveEvent) => void,
    onResync?: () => void,
    /** `false` while the feed is down (the dashboard says so), `true` once control answers again. */
    onLive?: (live: boolean) => void,
    /** The feed closed because the session ended (`401` from `/auth/me`): it is not reopened. */
    onSignedOut?: () => void,
  ): Unsubscribe;
  /** Current time in ms. Real time against control; the replay clock in fixture mode. */
  now(): number;
}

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
    /** Control's id for the request; a server error shows it as "(ref …)" so it can be found in control's logs. */
    readonly requestId?: string,
    /** The error body's `details` as control sent them, e.g. `used_by` of a secret or `github_status` of a GitHub failure. */
    readonly details?: unknown,
  ) {
    const text = fields.length ? `${message}: ${fields.map((f) => (f.path ? `${f.path}: ${f.message}` : f.message)).join('; ')}` : message;
    super(requestId && status >= 500 ? `${text} (ref ${requestId})` : text);
    this.name = 'ApiRequestError';
  }
}

/** The `{path, message}` entries of an error's `details`; anything else is ignored. */
function fieldErrors(details: unknown): FieldError[] {
  if (!Array.isArray(details)) return [];
  return details.flatMap((d) =>
    d && typeof d === 'object' && typeof (d as FieldError).message === 'string'
      ? [{ path: typeof (d as FieldError).path === 'string' ? (d as FieldError).path : '', message: (d as FieldError).message }]
      : [],
  );
}

/**
 * The error for a non-2xx answer: control's `ApiError` body when it sent one. Without one, the answer came from
 * something in front of control (a reverse proxy's 502 while control restarts): say that, never the operation's name.
 */
export function responseError(status: number, json: unknown): ApiRequestError {
  const parsed = ApiError.safeParse(json);
  if (!parsed.success) {
    if (status === 502 || status === 503 || status === 504)
      return new ApiRequestError(
        status,
        'network',
        `Control did not answer (HTTP ${status} from a proxy). Check that it is running, then retry.`,
      );
    if (status === 401) return new ApiRequestError(status, 'unauthorized', 'Sign in again (HTTP 401).');
    return new ApiRequestError(
      status,
      'internal',
      `Got HTTP ${status} without control's answer: a proxy may be in the way. Retry; if it repeats, check the dashboard's address.`,
    );
  }
  const { code, message, details, request_id } = parsed.data.error;
  return new ApiRequestError(status, code, message, fieldErrors(details), request_id, details);
}

/** A 2xx answer that isn't what control sends: a page in front of control, or a dashboard older than control. */
function contractError(op: OperationId, status: number, json: unknown, detail: string): ApiRequestError {
  // The validation detail is for developers: the console keeps it, the user gets what to do.
  console.warn(`${op}: response does not match the contract: ${detail}`);
  return new ApiRequestError(
    status,
    'internal',
    json === null || typeof json !== 'object'
      ? "Got a web page instead of control's answer: a proxy or login page may be in the way. Reload the page; check that a change was saved."
      : "Control's answer didn't match this dashboard version: reload the page.",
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

export { LIVE_EVENT_TYPES };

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

  return {
    mode: 'api',
    async call(op, args = {}, callOpts = {}) {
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
          signal: callOpts.signal,
        });
      } catch (e) {
        // A cancelled query: its abort error, not "cannot reach control".
        if (callOpts.signal?.aborted) throw e;
        throw new ApiRequestError(0, 'network', `Cannot reach control: ${errorMessage(e)}`);
      }
      const text = await res.text();
      const json: unknown = text ? safeJson(text) : null;
      if (!res.ok) throw responseError(res.status, json);
      const schema = route.response as z.ZodType | null;
      if (!schema || !validate) return json as ApiResponse<typeof op>;
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw contractError(op, res.status, json, parsed.error.message);
      return parsed.data as ApiResponse<typeof op>;
    },
    blobUrl: (sha256) => `${base}/api/v1/blobs/${sha256}`,
    subscribe(projectId, onEvent, onResync, onLive, onSignedOut) {
      const url = base + buildPath(getRoute('streamEvents').path, { project_id: projectId });
      const make = () => (opts.eventSource ? opts.eventSource(url) : new EventSource(url, { withCredentials: true }));
      // Control sends `ready` on every connect. EventSource reconnects on its own after a drop; the first `ready` is
      // the initial connect, every later one a reconnect.
      let connected = false;
      let stopped = false;
      let failures = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const handler = (m: MessageEvent) => {
        const data = safeJson(m.data);
        const parsed = LiveEvent.safeParse(data);
        if (parsed.success) onEvent(parsed.data);
        // Dropped either way; in a dev build (and the tests) say so, so a contract drift doesn't vanish unseen.
        else if (import.meta.env.DEV) {
          const type = (data as { type?: unknown } | null)?.type ?? m.type;
          console.warn(`live event ${String(type || 'message')} does not match the contract: ${parsed.error.message}`);
        }
      };
      // A 401 on reconnect closes the stream like a proxy's 502 does; only `/auth/me` tells them apart.
      const signedOut = async () => {
        try {
          return (await doFetch(`${base}${getRoute('getMe').path}`, { credentials: 'same-origin' })).status === 401;
        } catch {
          return false; // control unreachable: retry like any other drop
        }
      };
      const open = (): EventSource => {
        const s = make();
        s.addEventListener('ready', (() => {
          failures = 0;
          onLive?.(true);
          if (connected) onResync?.();
          connected = true;
        }) as EventListener);
        for (const t of LIVE_EVENT_TYPES) s.addEventListener(t, handler as EventListener);
        s.onmessage = handler;
        s.onerror = () => {
          onLive?.(false);
          // CONNECTING: the browser retries by itself. CLOSED: it gave up for good (a non-200 answer on reconnect,
          // e.g. a proxy's 502 while control restarts), so open a new stream after 1, 2, 4 … 30 s.
          if (stopped || s.readyState !== 2) return;
          s.close();
          clearTimeout(timer);
          void signedOut().then((out) => {
            if (stopped) return;
            if (out) {
              stopped = true;
              return onSignedOut?.();
            }
            timer = setTimeout(
              () => {
                if (!stopped) es = open();
              },
              Math.min(30_000, 1000 * 2 ** failures++),
            );
          });
        };
        return s;
      };
      let es = open();
      return () => {
        stopped = true;
        clearTimeout(timer);
        es.close();
      };
    },
    now: () => Date.now(),
  };
}

export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
