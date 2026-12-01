import { readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { DATE_FORMATS, type Member, type MemberSettings } from '../src/shared/types.ts';
import { Mailer } from './mailer.ts';
import { HttpError, Store } from './store.ts';

export interface AppOptions {
  store?: Store;
  /** Enables `POST /__reset`. Off unless RESET_ENABLED=1. */
  resetEnabled?: boolean;
  /** Folder with the built SPA (`dist`). Static serving is skipped when unset. */
  staticDir?: string;
  mailer?: Mailer;
}

/** A handler result sent as a file download instead of JSON. */
class FileResponse {
  fileName: string;
  contentType: string;
  body: string;
  constructor(file: { fileName: string; contentType: string; body: string }) {
    this.fileName = file.fileName;
    this.contentType = file.contentType;
    this.body = file.body;
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};

type Handler = (ctx: { req: IncomingMessage; params: string[]; body: Record<string, unknown>; me: () => Member }) => unknown;

function send(res: ServerResponse, status: number, payload: unknown): void {
  const body = payload === undefined ? '' : JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new HttpError(400, 'Request body must be JSON.');
  }
}

export function createApp(options: AppOptions = {}) {
  const store = options.store ?? new Store();
  const mailer = options.mailer ?? new Mailer();
  const routes: [method: string, pattern: RegExp, handler: Handler][] = [];
  const route = (method: string, path: string, handler: Handler) => {
    routes.push([method, new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), handler]);
  };

  route('GET', '/healthz', () => ({ ok: true }));
  route('POST', '/api/login', ({ body }) => store.login(body.email, body.password));
  route('POST', '/api/logout', ({ req }) => {
    store.logout(bearer(req) ?? '');
    return { ok: true };
  });
  route('GET', '/api/bootstrap', ({ me }) => store.bootstrap(me()));
  route('POST', '/api/tasks', ({ body, me }) => {
    me();
    return store.createTask(body as never);
  });
  route('PATCH', '/api/tasks/:id', ({ params, body, me }) => {
    me();
    return store.updateTask(params[0]!, body as never);
  });
  route('DELETE', '/api/tasks/:id', ({ params, me }) => {
    me();
    store.deleteTask(params[0]!);
    return { ok: true };
  });
  route('POST', '/api/tasks/:id/restore', ({ params, me }) => {
    me();
    return store.restoreTask(params[0]!);
  });
  route('POST', '/api/tasks/:id/comments', ({ params, body, me }) => store.addComment(params[0]!, me().id, body.body));
  route('PATCH', '/api/projects/:id', ({ params, body, me }) => {
    me();
    return store.updateProject(params[0]!, body);
  });
  route('POST', '/api/projects/:id/star', ({ params, me }) => store.starProject(params[0]!, me()));
  route('DELETE', '/api/projects/:id/star', ({ params, me }) => store.starProject(params[0]!, me()));
  route('DELETE', '/api/projects/:id/completed', ({ params, me }) => {
    me();
    return { removed: store.clearCompleted(params[0]!) };
  });
  route('POST', '/api/exports', ({ body, me }) => {
    me();
    return store.startExport(body.format);
  });
  route('GET', '/api/exports/:id', ({ params, me }) => {
    me();
    return store.exportStatus(params[0]!);
  });
  route('GET', '/api/exports/:id/file', ({ params, me }) => {
    me();
    return new FileResponse(store.exportFile(params[0]!));
  });
  route('POST', '/api/members', ({ body, me }) => {
    me();
    return store.invite(body.email, body.role);
  });
  route('DELETE', '/api/members/:id', ({ params, me }) => {
    me();
    store.removeMember(params[0]!);
    return { ok: true };
  });
  route('POST', '/api/labels', ({ body, me }) => {
    me();
    return store.createLabel(body.name, body.color);
  });
  route('DELETE', '/api/labels/:id', ({ params, me }) => {
    me();
    store.deleteLabel(params[0]!);
    return { ok: true };
  });
  route('PUT', '/api/me', ({ body, me }) => store.updateProfile(me(), body));
  route('PUT', '/api/me/preferences', ({ body, me }) => store.updatePreferences(me(), body));
  route('PUT', '/api/me/settings', async ({ body, me }) => {
    const member = store.updateSettings(me(), body as Partial<MemberSettings>);
    const format = DATE_FORMATS.find((f) => f.id === member.dateFormat)?.name;
    await mailer.send({
      to: member.email,
      subject: 'Your TaskBoard preferences were changed',
      text: `Date format: ${format}\nWeekly summary: ${member.weeklySummary ? 'on' : 'off'}`,
    });
    return member;
  });
  if (options.resetEnabled) {
    route('POST', '/__reset', () => {
      store.reset();
      mailer.outbox = [];
      return { ok: true };
    });
  }

  async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
    if (!options.staticDir) return false;
    const safe = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
    let file = join(options.staticDir, safe);
    let isAsset = extname(safe) !== '';
    try {
      if (!isAsset || !(await stat(file)).isFile()) throw new Error('fallback');
    } catch {
      if (isAsset) return false;
      file = join(options.staticDir, 'index.html');
      isAsset = false;
    }
    const content = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': isAsset && safe.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(content);
    return true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      for (const [method, pattern, handler] of routes) {
        const match = pattern.exec(url.pathname);
        if (!match || method !== req.method) continue;
        const body = await readBody(req);
        const me = () => store.memberForToken(bearer(req));
        const result = await handler({ req, params: match.slice(1).map(decodeURIComponent), body, me });
        if (result instanceof FileResponse) {
          res.writeHead(200, {
            'content-type': result.contentType,
            'content-disposition': `attachment; filename="${result.fileName}"`,
            'cache-control': 'no-store',
          });
          res.end(Buffer.from(result.body, 'latin1'));
          return;
        }
        send(res, method === 'POST' && url.pathname !== '/api/login' && !url.pathname.startsWith('/__') ? 201 : 200, result);
        return;
      }
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__')) {
        send(res, 404, { error: 'Not found.' });
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (await serveStatic(url.pathname, res))) return;
      send(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (err instanceof HttpError) {
        send(res, err.status, { error: err.message, ...(err.fields ? { fields: err.fields } : {}) });
      } else {
        console.error(err);
        send(res, 500, { error: 'Something went wrong on the server.' });
      }
    }
  }

  return { store, mailer, handle };
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}
