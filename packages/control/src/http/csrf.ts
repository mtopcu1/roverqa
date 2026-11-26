// Cross-site request guard for browser (cookie) requests to /api/*.
// The session cookie is SameSite=Lax: a page on the same site (e.g. the app under test on another localhost port)
// gets it sent with its POSTs, and a <form enctype="text/plain"> can carry a JSON body without a CORS preflight. So:
// - a state-changing request from a browser must come from the dashboard's own origin (Origin / Sec-Fetch-Site);
// - a request body must be declared as JSON (forms can't send application/json without a preflight);
// - the first-start login (which sets the admin password) is only taken from a loopback or the public URL's host,
//   so a DNS-rebinding page can't pick the password.
// Requests with an Authorization header (API tokens, agents, hosts) are not browser-ambient and are not checked.
import type { Context, MiddlewareHandler } from 'hono';
import type { Control } from '../context.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const refuse = (c: Context, status: 403 | 415, message: string) =>
  c.json({ error: { code: status === 403 ? 'forbidden' : 'bad_request', message } }, status);

function hostOf(url: string): string | null {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
}

/** Why a browser request is refused as cross-site, or null. Exported for tests. */
export function crossSiteReason(
  h: { origin?: string | undefined; secFetchSite?: string | undefined; host?: string | undefined },
  publicUrl: string,
): string | null {
  if (h.secFetchSite && h.secFetchSite !== 'same-origin' && h.secFetchSite !== 'none')
    return `cross-site request refused (${h.secFetchSite})`;
  if (h.origin === undefined) return null; // not a browser, or a same-origin request from an old browser
  const origin = h.origin === 'null' ? null : hostOf(h.origin);
  if (!origin) return 'cross-site request refused (opaque origin)';
  const allowed = [h.host?.toLowerCase(), hostOf(publicUrl)].filter(Boolean);
  return allowed.includes(origin) ? null : `cross-site request refused (origin ${h.origin})`;
}

function hasBody(c: Context): boolean {
  const len = c.req.header('content-length');
  if (len !== undefined) return len !== '0';
  return c.req.header('transfer-encoding') !== undefined || c.req.raw.body !== null;
}

export function csrfGuard(ctl: Control): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE.has(c.req.method) || c.req.header('authorization')) return next();
    const reason = crossSiteReason(
      { origin: c.req.header('origin'), secFetchSite: c.req.header('sec-fetch-site'), host: c.req.header('host') },
      ctl.config.public_url,
    );
    if (reason) return refuse(c, 403, reason);
    if (hasBody(c) && !/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? ''))
      return refuse(c, 415, 'request body must be application/json');
    if (c.req.path.endsWith('/auth/login') && ctl.auth.isFirstStart()) {
      const origin = c.req.header('origin');
      const name = origin ? hostOf(origin)?.replace(/:\d+$/, '') : null;
      if (origin && name && !LOOPBACK.has(name) && hostOf(origin) !== hostOf(ctl.config.public_url))
        return refuse(c, 403, 'first start: set the admin password from localhost or ROVERQA_PUBLIC_URL, or set ROVERQA_ADMIN_PASSWORD');
    }
    return next();
  };
}
