// Cross-site request guard for browser (cookie) requests to /api/*.
// The session cookie is SameSite=Lax: a page on the same site (e.g. the app under test on another localhost port)
// gets it sent with its POSTs, and a <form enctype="text/plain"> can carry a JSON body without a CORS preflight. So:
// - a state-changing request from a browser must come from the dashboard's own origin (Origin / Sec-Fetch-Site);
// - a request body must be declared as JSON (forms can't send application/json without a preflight);
// - the first-start login (which sets the admin password) is only taken from a client on this machine (a loopback
//   peer, with a loopback or same-host Origin) or from a browser on ROVERQA_PUBLIC_URL, so neither a DNS-rebinding
//   page nor another machine on the network can pick the password. This check runs for every request, with or
//   without an Authorization header.
// Other requests with an Authorization header (API tokens, agents, hosts) are not browser-ambient and are not checked.
import type { Context, MiddlewareHandler } from 'hono';
import type { Control } from '../context.js';
import { clientAddress, isLoopback } from './peer.js';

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

const FIRST_START_REFUSED = 'first start: set the admin password from localhost or ROVERQA_PUBLIC_URL, or set ROVERQA_ADMIN_PASSWORD';

/**
 * Why a first-start login (it sets the admin password) is refused, or null. A loopback peer (or none: in process)
 * may set it, unless a browser says the page is on another site; a peer on another machine only from a browser on
 * the public URL.
 */
function firstStartReason(c: Context, publicUrl: string): string | null {
  const peer = clientAddress(c);
  const origin = c.req.header('origin');
  const originHost = origin ? hostOf(origin) : null;
  if (peer === null || isLoopback(peer)) {
    const name = originHost?.replace(/:\d+$/, '');
    return origin && name && !LOOPBACK.has(name) && originHost !== hostOf(publicUrl) ? FIRST_START_REFUSED : null;
  }
  return originHost !== null && originHost === hostOf(publicUrl) ? null : FIRST_START_REFUSED;
}

export function csrfGuard(ctl: Control): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE.has(c.req.method)) return next();
    if (c.req.path.endsWith('/auth/login') && ctl.auth.isFirstStart()) {
      const reason = firstStartReason(c, ctl.config.public_url);
      if (reason) {
        ctl.log('warn', 'first-start login refused', { client: clientAddress(c), origin: c.req.header('origin') ?? null });
        return refuse(c, 403, reason);
      }
    }
    if (c.req.header('authorization')) return next();
    const reason = crossSiteReason(
      { origin: c.req.header('origin'), secFetchSite: c.req.header('sec-fetch-site'), host: c.req.header('host') },
      ctl.config.public_url,
    );
    if (reason) return refuse(c, 403, reason);
    // nosemgrep: regex_dos -- constant, anchored, single quantifier: linear
    if (hasBody(c) && !/^application\/json\s*(;|$)/i.test(c.req.header('content-type') ?? ''))
      return refuse(c, 415, 'request body must be application/json');
    return next();
  };
}
