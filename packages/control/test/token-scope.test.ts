// Token management needs a dashboard session: an API token can call the API, but it cannot create tokens (of either
// scope), revoke tokens or sign the admin out. A session can, and an agent token it creates still gets its jobs.
import type { ControlMessage } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAgent } from './fake-agent.js';
import { serverControl, testControl } from './helpers/control.js';

const HOST = 'localhost:8640';

describe('token management', () => {
  let t: ReturnType<typeof testControl>;
  beforeEach(() => {
    t = testControl();
    t.ctl.auth.applyEnvPassword('admin-password-1');
  });
  afterEach(() => t.close());

  async function sessionCookie(): Promise<string> {
    const res = await t.app.request(`http://${HOST}/api/v1/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ password: 'admin-password-1' }),
      headers: { 'content-type': 'application/json', origin: `http://${HOST}` },
    });
    expect(res.status).toBe(200);
    return res.headers.get('set-cookie')!.split(';')[0]!;
  }

  const asSession = (cookie: string, method: string, path: string, body?: unknown) =>
    t.app.request(`http://${HOST}${path}`, {
      method,
      headers: { cookie, origin: `http://${HOST}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  it('refuses token creation, token revocation and sign-out-all with an API token', async () => {
    const cookie = await sessionCookie();
    const other = t.ctl.auth.createToken('other', 'api').token;
    for (const scope of ['api', 'agent']) {
      const res = await t.call('POST', '/api/v1/tokens', { name: 'minted', scope });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
    expect((await t.call('DELETE', `/api/v1/tokens/${other.id}`)).status).toBe(403);
    expect((await t.call('POST', '/api/v1/auth/logout-all')).status).toBe(403);

    // Nothing changed: no new token, the other token is live, the admin is still signed in.
    expect(t.ctl.auth.tokens().map((x) => x.name)).not.toContain('minted');
    expect(t.ctl.auth.token(other.id)!.revoked_at).toBeNull();
    expect((await asSession(cookie, 'GET', '/api/v1/auth/me')).status).toBe(200);
  });

  it('still lets an API token list tokens', async () => {
    expect((await t.call('GET', '/api/v1/tokens')).status).toBe(200);
  });

  it('allows the same calls from a dashboard session', async () => {
    const cookie = await sessionCookie();
    const api = await asSession(cookie, 'POST', '/api/v1/tokens', { name: 'ci', scope: 'api' });
    expect(api.status).toBe(201);
    const agent = await asSession(cookie, 'POST', '/api/v1/tokens', { name: 'agent', scope: 'agent' });
    expect(agent.status).toBe(201);
    const { token } = (await api.json()) as { token: { id: string } };
    expect((await asSession(cookie, 'DELETE', `/api/v1/tokens/${token.id}`)).status).toBe(200);
    expect(t.ctl.auth.token(token.id)!.revoked_at).not.toBeNull();
    const out = await asSession(cookie, 'POST', '/api/v1/auth/logout-all');
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ ok: true, signed_out: 1 });
  });
});

describe('an agent token created from a session', () => {
  let srv: Awaited<ReturnType<typeof serverControl>>;
  beforeEach(async () => {
    srv = await serverControl({ helloTimeoutMs: 500, log: () => {} });
    srv.control.auth.applyEnvPassword('admin-password-1');
  });
  afterEach(async () => {
    await srv.cleanup();
  });

  it('connects and is assigned jobs with the project credentials', async () => {
    const login = await fetch(`${srv.url}/api/v1/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ password: 'admin-password-1' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const session = { cookie, 'content-type': 'application/json' };
    const created = await fetch(`${srv.url}/api/v1/tokens`, {
      method: 'POST',
      headers: session,
      body: JSON.stringify({ name: 'compose agent', scope: 'agent' }),
    });
    expect(created.status).toBe(201);
    const { secret } = (await created.json()) as { secret: string };

    const cred = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/credentials/sample_login`, {
      method: 'PUT',
      headers: session,
      body: JSON.stringify({ value: 'sample-value-123' }),
    });
    expect(cred.status).toBe(200);
    const run = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
      method: 'POST',
      headers: session,
      body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
    });
    expect(run.status).toBe(201);

    const agent = new FakeAgent({ url: srv.url, token: secret, name: 'session-made' });
    expect((await agent.connect()).type).toBe('welcome');
    const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
      ControlMessage,
      { type: 'job.assign' }
    >;
    expect(assign.payload.credentials.map((c) => c.name)).toContain('sample_login');
    await agent.close();
  });
});
