// Cross-site request forgery against the cookie-authenticated API: a page on another origin (or on the same site,
// e.g. the app under test on another localhost port) must not drive control with the admin's session cookie, and
// must not pick the admin password on first start.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { crossSiteReason } from '../src/http/csrf.js';
import { testControl } from './helpers/control.js';

let t: ReturnType<typeof testControl>;
beforeEach(() => {
  t = testControl();
});
afterEach(() => t.close());

const HOST = 'localhost:8640';

async function login(password = 'a-good-password'): Promise<string> {
  const res = await t.app.request(`http://${HOST}/api/v1/auth/login`, {
    method: 'POST',
    body: JSON.stringify({ password }),
    headers: { 'content-type': 'application/json', origin: `http://${HOST}`, 'sec-fetch-site': 'same-origin' },
  });
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

const createToken = (headers: Record<string, string>, body = JSON.stringify({ name: 'x', scope: 'api' })) =>
  t.app.request(`http://${HOST}/api/v1/tokens`, { method: 'POST', body, headers });

describe('cross-site request guard', () => {
  it('refuses a text/plain form post that carries JSON (first-start password takeover)', async () => {
    // <form method=POST enctype=text/plain action=http://localhost:8640/api/v1/auth/login> from any website.
    const res = await t.app.request(`http://${HOST}/api/v1/auth/login`, {
      method: 'POST',
      body: '{"password":"pwned","x":"="}',
      headers: { 'content-type': 'text/plain', origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' },
    });
    expect(res.status).toBe(403);
    expect(t.ctl.auth.isFirstStart()).toBe(true);
  });

  it('refuses a JSON body sent as text/plain even without Origin headers', async () => {
    const res = await t.app.request(`http://${HOST}/api/v1/auth/login`, {
      method: 'POST',
      body: '{"password":"pwned"}',
      headers: { 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(415);
    expect(t.ctl.auth.isFirstStart()).toBe(true);
  });

  it('refuses a non-JSON body with a content-length (as real requests through the node server carry)', async () => {
    const send = (contentType: string, body = '{"password":"pwned"}') =>
      t.app.request(`http://${HOST}/api/v1/auth/login`, {
        method: 'POST',
        body,
        headers: { 'content-type': contentType, 'content-length': String(Buffer.byteLength(body)) },
      });
    expect((await send('text/plain')).status).toBe(415);
    // A CORS-safelisted type that only mentions JSON in a parameter is still not JSON.
    expect((await send('text/plain; charset=application/json')).status).toBe(415);
    expect((await send('text/plain;application/json')).status).toBe(415);
    expect(t.ctl.auth.isFirstStart()).toBe(true);
    // An empty body needs no type; a JSON body with a length goes through.
    expect((await send('text/plain', '')).status).not.toBe(415);
    expect((await send('application/json; charset=utf-8', '{"password":"a-good-password"}')).status).toBe(200);
  });

  it('refuses the first-start login from a DNS-rebinding origin', async () => {
    const res = await t.app.request('http://rebind.attacker.example:8640/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: 'pwned' }),
      headers: { 'content-type': 'application/json', origin: 'http://rebind.attacker.example:8640', host: 'rebind.attacker.example:8640' },
    });
    expect(res.status).toBe(403);
    expect(t.ctl.auth.isFirstStart()).toBe(true);
  });

  describe('first-start login from the network', () => {
    const PUBLIC = 'https://rover.example.com';
    // The TCP peer as the node server reports it (in process there is no socket).
    const from = (address: string) => ({ incoming: { socket: { remoteAddress: address } } });
    const firstLogin = (peer: string, headers: Record<string, string> = {}, password = 'a-good-password') =>
      t.app.request(
        `http://192.0.2.10:8640/api/v1/auth/login`,
        { method: 'POST', body: JSON.stringify({ password }), headers: { 'content-type': 'application/json', ...headers } },
        from(peer),
      );

    beforeEach(() => {
      t.close();
      t = testControl({ config: { public_url: PUBLIC } });
    });

    it('refuses a client on another machine that sends no Origin', async () => {
      const res = await firstLogin('192.0.2.7');
      expect(res.status).toBe(403);
      expect(t.ctl.auth.isFirstStart()).toBe(true);
    });

    it('refuses it with an Authorization header too', async () => {
      const res = await firstLogin('192.0.2.7', { authorization: 'Bearer anything' });
      expect(res.status).toBe(403);
      expect(t.ctl.auth.isFirstStart()).toBe(true);
    });

    it('refuses an Origin of localhost from another machine', async () => {
      const res = await firstLogin('192.0.2.7', { origin: 'http://localhost:8640' });
      expect(res.status).toBe(403);
      expect(t.ctl.auth.isFirstStart()).toBe(true);
    });

    it('accepts a client on this machine', async () => {
      for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
        t.close();
        t = testControl({ config: { public_url: PUBLIC } });
        expect((await firstLogin(peer)).status, peer).toBe(200);
        expect(t.ctl.auth.isFirstStart()).toBe(false);
      }
    });

    it('accepts a browser on the public URL', async () => {
      const res = await firstLogin('192.0.2.7', { origin: PUBLIC, 'sec-fetch-site': 'same-origin' });
      expect(res.status).toBe(200);
      expect(t.ctl.auth.isFirstStart()).toBe(false);
    });

    it('logs where the first password was set from', async () => {
      const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
      t.close();
      t = testControl({ config: { public_url: PUBLIC }, log: (level, msg, extra) => lines.push({ level, msg, extra }) });
      expect((await firstLogin('127.0.0.1')).status).toBe(200);
      expect(lines).toContainEqual(expect.objectContaining({ level: 'warn', extra: expect.objectContaining({ client: '127.0.0.1' }) }));
    });

    it('needs a password of at least 12 characters', async () => {
      const short = await firstLogin('127.0.0.1', {}, 'short');
      expect(short.status).toBe(400);
      expect(t.ctl.auth.isFirstStart()).toBe(true);
      expect((await firstLogin('127.0.0.1', {}, 'twelve-chars')).status).toBe(200);
    });

    it('still checks a later login by its password alone', async () => {
      t.ctl.auth.applyEnvPassword('the-admin-password');
      expect((await firstLogin('192.0.2.7', {}, 'the-admin-password')).status).toBe(200);
    });
  });

  it('refuses same-site and cross-site state changes with the session cookie', async () => {
    const cookie = await login();
    // The app under test on another port of the same host is "same-site": SameSite=Lax sends the cookie.
    for (const h of <Record<string, string>[]>[
      { origin: 'http://localhost:8080', 'sec-fetch-site': 'same-site' },
      { origin: 'http://localhost:8080' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      const res = await createToken({ cookie, 'content-type': 'text/plain', ...h });
      expect(res.status, JSON.stringify(h)).toBe(403);
    }
    expect(t.ctl.auth.tokens().filter((x) => x.name === 'x')).toEqual([]);
  });

  it('still serves the dashboard (same origin) and token clients', async () => {
    const cookie = await login();
    const same = await createToken({
      cookie,
      'content-type': 'application/json',
      origin: `http://${HOST}`,
      'sec-fetch-site': 'same-origin',
    });
    expect(same.status).toBe(201);
    // A token client sends no Origin and no cookie: the guard lets it through (the route then decides).
    const token = await t.call('POST', '/api/v1/projects', {
      name: 'Via token',
      target: { platform: 'web', ready: { kind: 'url', url: 'http://localhost:5173/' } },
      vision_roles: { insight_endpoint_id: 'vep_localgpu' },
    });
    expect(token.status).toBe(201);
  });

  it('crossSiteReason', () => {
    const pub = 'https://rover.example.com';
    expect(crossSiteReason({ origin: 'https://rover.example.com', host: 'control:8640' }, pub)).toBeNull();
    expect(crossSiteReason({ origin: 'http://localhost:8640', host: 'localhost:8640' }, pub)).toBeNull();
    expect(crossSiteReason({ host: 'localhost:8640' }, pub)).toBeNull();
    expect(crossSiteReason({ origin: 'http://localhost:8080', host: 'localhost:8640' }, pub)).not.toBeNull();
    expect(crossSiteReason({ secFetchSite: 'same-site', host: 'localhost:8640' }, pub)).not.toBeNull();
  });
});
