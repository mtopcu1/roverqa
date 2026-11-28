// HTTP API (Hono). Every route in API_ROUTES is registered from the table: params, query and body are validated with
// the route's zod schemas, the handler's result is parsed with the route's `response` schema, and every error is an
// ApiError body. The agent WebSocket upgrade is handled by the Node server (see server.ts), not here.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { API_PREFIX, API_ROUTES, type ApiHandlerTable, type ApiRoute, parseStrict } from '@roverqa/shared';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { ZodError, type z } from 'zod';
import { bearer, type Caller } from '../auth.js';
import type { Control } from '../context.js';
import { GitHubError } from '../github/client.js';
import { githubControlError } from '../github/errors.js';
import { ControlError } from '../util/errors.js';
import { BODY_LIMITS, readBody } from './body.js';
import { csrfGuard } from './csrf.js';
import { mountGitHubApp } from './github-app.js';
import { handlers } from './handlers.js';

/** What the server adds to every parsed request. */
export interface ReqContext {
  c: Context;
  caller: Caller | { via: 'agent'; token_id: string };
}

/** Every HTTP handler, typed by its route: parsed params, query and body in, the response schema's input out. */
export type Handlers = ApiHandlerTable<Control, ReqContext, Response>;
export type HandledOperation = keyof Handlers;
export type Handler<O extends HandledOperation> = Handlers[O];
/** A request as a handler of `O` gets it. */
export type Req<O extends HandledOperation> = Parameters<Handler<O>>[1];

const BLOB_PATH = /^\/api\/v1\/agent\/blobs\/[^/]+$/;
const PUBLIC_PATHS = new Set(
  (API_ROUTES as readonly ApiRoute[]).filter((r) => 'public' in r && r.public).map((r) => `${r.method.toUpperCase()} ${r.path}`),
);

const honoPath = (p: string) => p.replace(/\{(\w+)\}/g, ':$1');

function errorResponse(c: Context, e: unknown, log: Control['log']): Response {
  if (e instanceof ControlError) return c.json(e.toBody(), e.status as 400);
  // A GitHub call that no handler mapped: still a readable message, never "internal error".
  if (e instanceof GitHubError) {
    const mapped = githubControlError(e, e.path.match(/^\/repos\/([^/]+\/[^/]+)/)?.[1] ?? 'the repo')!;
    log('warn', 'GitHub call failed', { error: e.message });
    return c.json(mapped.toBody(), mapped.status as 400);
  }
  if (e instanceof ZodError) {
    return c.json(
      {
        error: {
          code: 'bad_request',
          message: 'validation failed',
          details: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      },
      400,
    );
  }
  log('error', 'unhandled error', { error: String((e as Error)?.stack ?? e) });
  return c.json({ error: { code: 'internal', message: 'internal error' } }, 500);
}

function authenticate(ctl: Control, c: Context, route: ApiRoute): ReqContext['caller'] {
  const secret = bearer(c.req.header('authorization'));
  if (route.tag === 'agent-transport') {
    const v = secret ? ctl.auth.verifyToken(secret, 'agent') : null;
    if (v?.status === 'ok') return { via: 'agent', token_id: v.token.id };
    throw new ControlError('unauthorized', 'agent token required');
  }
  if (secret) {
    const v = ctl.auth.verifyToken(secret, 'api');
    if (v.status === 'ok') return { via: 'token', token_id: v.token.id, name: v.token.name };
    throw new ControlError('unauthorized', v.status === 'revoked' ? 'token revoked' : 'invalid token');
  }
  const sid = getCookie(c, 'roverqa_session');
  if (sid && ctl.auth.checkSession(sid)) return { via: 'session' };
  throw new ControlError('unauthorized', 'login required', { first_start: ctl.auth.isFirstStart() });
}

export function createApp(ctl: Control): Hono {
  const app = new Hono();
  // Baseline headers on every response: no framing (clickjacking), no MIME sniffing, no referrer to other sites.
  app.use('*', async (c, next) => {
    await next();
    c.header('x-content-type-options', 'nosniff');
    c.header('x-frame-options', 'DENY');
    if (!c.res.headers.has('content-security-policy')) c.header('content-security-policy', "frame-ancestors 'none'");
    c.header('referrer-policy', 'same-origin');
  });
  app.use('/api/*', csrfGuard(ctl));
  // Every request body is bounded before anyone parses it. The blob upload has its own, larger limit, checked after
  // the agent token so an anonymous client can't make control buffer 64 MB.
  app.use('*', async (c, next) => {
    if (!c.req.raw.body || (c.req.method === 'PUT' && BLOB_PATH.test(c.req.path))) return next();
    const max = PUBLIC_PATHS.has(`${c.req.method} ${c.req.path}`) ? BODY_LIMITS.public : BODY_LIMITS.default;
    try {
      const data = await readBody(c, max);
      c.req.raw = new Request(c.req.raw, { body: new Uint8Array(data) });
    } catch (e) {
      return errorResponse(c, e, ctl.log);
    }
    return next();
  });

  for (const route of API_ROUTES as readonly ApiRoute[]) {
    if (route.operationId === 'agentWebSocket') continue;
    // The loop is over all routes, so TypeScript can't pair this handler with its route: its own types were checked
    // where the table was written (Handlers), and the route's schemas parse the request and the result here.
    const handler = handlers[route.operationId as HandledOperation] as (ctl: Control, req: unknown) => unknown;
    // Bodies and queries of the dashboard/API routes are strict: an unknown (e.g. misspelt) key is a 400, never a
    // silent no-op. Agent and host transport stay lenient, so a newer agent or supervisor can talk to an older control.
    const transport = route.tag === 'agent-transport' || route.tag === 'host-transport';
    const parse = (schema: z.ZodType, input: unknown) => (transport ? schema.parse(input) : parseStrict(schema, input));
    app.on(route.method.toUpperCase(), honoPath(route.path), async (c) => {
      try {
        const caller = 'public' in route && route.public ? ({ via: 'session' } as const) : authenticate(ctl, c, route);
        const params = 'params' in route && route.params ? (route.params.parse(c.req.param()) as Record<string, string>) : {};
        const query = 'query' in route && route.query ? parse(route.query, c.req.query()) : {};
        let body: unknown;
        if ('body' in route && route.body) {
          let raw: unknown;
          try {
            raw = await c.req.json();
          } catch {
            throw new ControlError('bad_request', 'body must be JSON');
          }
          body = parse(route.body, raw);
        }
        const out = await handler(ctl, { c, params, query, body, caller });
        if (out instanceof Response) return out;
        const schema = route.response as z.ZodType | null;
        let validated: unknown;
        try {
          validated = schema ? schema.parse(out) : out;
        } catch (e) {
          ctl.log('error', 'response failed its contract schema', { operation: route.operationId, error: String(e) });
          throw new ControlError('internal', `response of ${route.operationId} failed validation`);
        }
        return c.json(validated as object, ('status' in route && route.status ? route.status : 200) as 200);
      } catch (e) {
        return errorResponse(c, e, ctl.log);
      }
    });
  }

  // Connect GitHub: the two browser redirects from github.com (the JSON routes are in the table above).
  mountGitHubApp(app, ctl);

  app.all(`${API_PREFIX}/*`, (c) => c.json({ error: { code: 'not_found', message: `no route ${c.req.method} ${c.req.path}` } }, 404));

  if (ctl.dashboardDir) {
    const root = resolve(ctl.dashboardDir);
    app.get('*', (c) => serveStatic(c, root));
  }
  return app;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

/** Serve the dashboard build; unknown paths fall back to index.html (client-side routing). */
function serveStatic(c: Context, root: string): Response {
  const rel = decodeURIComponent(c.req.path).replace(/^\/+/, '');
  let file = resolve(root, rel);
  if (file !== root && !file.startsWith(root + sep)) return c.text('not found', 404);
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html');
  if (!existsSync(file)) return c.text('dashboard not built', 404);
  const ext = extname(file);
  const headers: Record<string, string> = { 'content-type': MIME[ext] ?? 'application/octet-stream' };
  headers['cache-control'] = ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable';
  return new Response(readFileSync(file), { headers });
}
