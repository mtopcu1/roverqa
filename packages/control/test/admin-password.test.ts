// Changing the admin password and signing sessions out: a new ROVERQA_ADMIN_PASSWORD at start replaces the stored
// one, POST /auth/password and POST /auth/logout-all sign other sessions out, live streams of a signed-out session
// end, and expired sessions are purged on login.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_TTL_MS } from '../src/auth.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

let t: ReturnType<typeof testControl>;
let clock: ManualClock;
beforeEach(() => {
  clock = new ManualClock();
  t = testControl({ clock });
  t.ctl.auth.applyEnvPassword('first-password-A');
});
afterEach(() => t.close());

async function login(password: string): Promise<{ status: number; cookie: string }> {
  const res = await t.app.request('/api/v1/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
    headers: { 'content-type': 'application/json' },
  });
  return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '' };
}

const asSession = (cookie: string, method = 'GET', path = '/api/v1/auth/me', body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

const sessionRows = () => (t.ctl.db.prepare('SELECT COUNT(*) AS n FROM admin_sessions').get() as { n: number }).n;

describe('ROVERQA_ADMIN_PASSWORD at start', () => {
  it('a new value replaces the password and signs every session out', async () => {
    const a = await login('first-password-A');
    expect(a.status).toBe(200);
    expect((await asSession(a.cookie)).status).toBe(200);
    expect(t.ctl.auth.applyEnvPassword('first-password-A')).toBe('unchanged');
    expect((await asSession(a.cookie)).status).toBe(200);

    // "Restart" with another value.
    expect(t.ctl.auth.applyEnvPassword('second-password-B')).toBe('changed');
    expect((await login('first-password-A')).status).toBe(401);
    expect((await asSession(a.cookie)).status).toBe(401);
    expect((await login('second-password-B')).status).toBe(200);
  });
});

describe('POST /auth/password', () => {
  it('needs the current password, keeps the caller signed in and signs every other session out', async () => {
    const mine = await login('first-password-A');
    const other = await login('first-password-A');
    const change = (current_password: string, new_password: string) =>
      asSession(mine.cookie, 'POST', '/api/v1/auth/password', { current_password, new_password });

    expect((await change('not-the-password', 'a-brand-new-password')).status).toBe(403);
    expect((await change('first-password-A', 'too-short')).status).toBe(400);
    expect((await asSession(other.cookie)).status).toBe(200); // a refused change signs no one out

    expect((await change('first-password-A', 'a-brand-new-password')).status).toBe(200);
    expect((await asSession(mine.cookie)).status).toBe(200);
    expect((await asSession(other.cookie)).status).toBe(401);
    expect((await login('first-password-A')).status).toBe(401);
    expect((await login('a-brand-new-password')).status).toBe(200);
  });

  it('called with an API token, signs every session out', async () => {
    const s = await login('first-password-A');
    const r = await t.call('POST', '/api/v1/auth/password', { current_password: 'first-password-A', new_password: 'a-brand-new-password' });
    expect(r.status).toBe(200);
    expect((await asSession(s.cookie)).status).toBe(401);
  });
});

describe('POST /auth/logout-all', () => {
  it('signs out every session, the caller included', async () => {
    const mine = await login('first-password-A');
    const other = await login('first-password-A');
    const res = await asSession(mine.cookie, 'POST', '/api/v1/auth/logout-all');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, signed_out: 2 });
    expect(res.headers.get('set-cookie')).toMatch(/roverqa_session=;/);
    expect((await asSession(mine.cookie)).status).toBe(401);
    expect((await asSession(other.cookie)).status).toBe(401);
    expect((await asSession(other.cookie, 'POST', '/api/v1/auth/logout-all')).status).toBe(401);
  });

  it('ends the live event stream of a signed-out session', async () => {
    const s = await login('first-password-A');
    const P = fixtures().project.id;
    const res = await asSession(s.cookie, 'GET', `/api/v1/projects/${P}/events`);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    expect(dec.decode((await reader.read()).value)).toContain('event: ready');
    t.ctl.auth.logoutAll();
    t.ctl.bus.publish(P, { type: 'map.updated', map_version: 99 }); // wakes the stream
    let rest = '';
    for (let r = await reader.read(); !r.done; r = await reader.read()) rest += dec.decode(r.value);
    expect(rest).not.toContain('map.updated');
  });
});

describe('expired sessions', () => {
  it('stop working once the session time-to-live has passed', async () => {
    const s = await login('first-password-A');
    const id = decodeURIComponent(s.cookie.split('=')[1]!);
    clock.advance(SESSION_TTL_MS - 1000);
    expect(t.ctl.auth.checkSession(id)).toBe(true);
    expect((await asSession(s.cookie)).status).toBe(200);
    clock.advance(1000); // exactly at the expiry time
    expect(t.ctl.auth.checkSession(id)).toBe(false);
    expect((await asSession(s.cookie)).status).toBe(401);
    clock.advance(1);
    expect((await asSession(s.cookie, 'GET', `/api/v1/projects/${fixtures().project.id}`)).status).toBe(401);
  });

  it('are deleted at the next login', async () => {
    await login('first-password-A');
    await login('first-password-A');
    expect(sessionRows()).toBe(2);
    clock.advance(SESSION_TTL_MS + 1000);
    await login('first-password-A');
    expect(sessionRows()).toBe(1);
  });
});
