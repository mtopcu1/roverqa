// Request ids and the failed-request log: an "internal error" in the dashboard can be matched to its stack trace by
// the id in the body, and every refused or failed request leaves one log line (never the password or token).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { testControl } from './helpers/control.js';

type Line = { level: string; msg: string; extra: Record<string, unknown> };
let lines: Line[];
let t: ReturnType<typeof testControl>;
beforeEach(() => {
  lines = [];
  t = testControl({ log: (level, msg, extra) => lines.push({ level, msg, extra: extra ?? {} }) });
  t.ctl.auth.applyEnvPassword('right-password-A');
});
afterEach(() => t.close());

const failed = () => lines.filter((l) => l.msg === 'request failed');

describe('request ids', () => {
  it('a 500 carries a request id that matches its log lines, with the route template', async () => {
    vi.spyOn(t.ctl.store, 'projects').mockImplementation(() => {
      throw new Error('boom');
    });
    const res = await t.call('GET', '/api/v1/projects');
    expect(res.status).toBe(500);
    const id = (res.body as { error: { request_id?: string } }).error.request_id;
    expect(id).toMatch(/^[0-9A-Z]{26}$/);
    expect(res.res.headers.get('x-request-id')).toBe(id);
    expect(lines.find((l) => l.msg === 'unhandled error')?.extra).toMatchObject({ request_id: id });
    expect(failed()).toHaveLength(1);
    expect(failed()[0]).toMatchObject({
      level: 'error',
      extra: { request_id: id, method: 'GET', route: '/api/v1/projects', status: 500, caller: expect.stringMatching(/^token:/) },
    });
  });

  it('reuses a well-formed x-request-id and replaces a bad one', async () => {
    const ok = await t.call('GET', '/api/v1/projects', undefined, { 'x-request-id': 'proxy-abc_123' });
    expect(ok.res.headers.get('x-request-id')).toBe('proxy-abc_123');
    const bad = await t.call('GET', '/api/v1/projects', undefined, { 'x-request-id': 'x'.repeat(200) });
    expect(bad.res.headers.get('x-request-id')).toMatch(/^[0-9A-Z]{26}$/);
    expect(failed()).toEqual([]);
  });

  it('logs a wrong password and a bad token without the secret, with the route template', async () => {
    const login = await t.app.request('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password: 'wrong-password-B' }),
      headers: { 'content-type': 'application/json' },
    });
    expect(login.status).toBe(401);
    const bad = await t.app.request('/api/v1/findings/fnd_x1', { headers: { authorization: 'Bearer rqk_nope_secret' } });
    expect(bad.status).toBe(401);
    expect(failed().map((l) => l.extra)).toEqual([
      expect.objectContaining({ route: '/api/v1/auth/login', status: 401, caller: 'anonymous', error: 'wrong password' }),
      expect.objectContaining({ route: '/api/v1/findings/{finding_id}', status: 401, caller: 'bearer', error: 'invalid token' }),
    ]);
    expect(failed().every((l) => l.level === 'warn')).toBe(true);
    const all = JSON.stringify(lines);
    expect(all).not.toContain('wrong-password-B');
    expect(all).not.toContain('rqk_nope_secret');
  });

  it('a 404 for a missing thing is not logged as a failure', async () => {
    expect((await t.call('GET', '/api/v1/findings/fnd_missing1')).status).toBe(404);
    expect(failed()).toEqual([]);
  });
});
