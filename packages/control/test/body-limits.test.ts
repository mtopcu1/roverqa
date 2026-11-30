// Request body limits and the blob quota. Without them anyone who reaches control's port could make it buffer an
// unbounded body (login and host join need no credentials), and any agent token could fill the data disk.
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { HOST_JOIN_PATH } from '@roverqa/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checkControl } from '../src/health/checks.js';
import { BODY_LIMITS } from '../src/http/body.js';
import { ManualClock } from '../src/util/clock.js';
import { serverControl, sessionCookie, testControl } from './helpers/control.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;

/**
 * Stream a body of `total` bytes to the real server, 64 KB at a time, and stop as soon as the response arrives.
 * Returns the status and how much was written by then. `chunked`: no Content-Length.
 */
function stream(
  url: string,
  path: string,
  opts: { total: number; chunked: boolean; headers?: Record<string, string>; method?: string },
): Promise<{ status: number; written: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(path, url);
    const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers };
    if (!opts.chunked) headers['content-length'] = String(opts.total);
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: opts.method ?? 'POST', headers });
    let written = 0;
    let done = false;
    req.on('response', (res) => {
      done = true;
      let body = '';
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode!, written, body });
        req.destroy();
      });
    });
    req.on('error', (e) => {
      if (!done) reject(e);
    });
    const chunk = Buffer.alloc(64 * 1024, 'a');
    const pump = () => {
      while (!done && written < opts.total) {
        written += chunk.length;
        if (!req.write(chunk)) return void req.once('drain', pump);
      }
      if (!done) req.end();
    };
    req.write('{"password":"');
    pump();
  });
}

describe('request body limits (real server)', () => {
  let srv: Srv;
  beforeAll(async () => {
    srv = await serverControl({ helloTimeoutMs: 500, log: () => {} });
  });
  afterAll(async () => {
    await srv.cleanup();
  });

  it('refuses an oversized login body by its Content-Length, before reading it', async () => {
    const r = await stream(srv.url, '/api/v1/auth/login', { total: 400 * 1024 * 1024, chunked: false });
    expect(r.status).toBe(413);
    expect(JSON.parse(r.body)).toMatchObject({ error: { code: 'bad_request', message: expect.stringMatching(/too large/) } });
    expect(r.written).toBeLessThan(32 * 1024 * 1024);
    expect(srv.control.auth.isFirstStart()).toBe(true); // nothing was hashed or set
  });

  it('stops reading a chunked unauthenticated body once it passes the public limit', async () => {
    for (const path of ['/api/v1/auth/login', HOST_JOIN_PATH]) {
      const r = await stream(srv.url, path, { total: 64 * 1024 * 1024, chunked: true });
      expect(r.status).toBe(413);
      expect(r.written).toBeLessThan(32 * 1024 * 1024);
    }
  });

  it('caps an authenticated JSON body at the default limit', async () => {
    const r = await stream(srv.url, '/api/v1/projects', {
      total: BODY_LIMITS.default + 128 * 1024,
      chunked: true,
      headers: { authorization: `Bearer ${srv.apiToken}` },
    });
    expect(r.status).toBe(413);
  });

  it('refuses a blob over its limit by Content-Length, and an anonymous blob upload before reading it', async () => {
    const sha = 'a'.repeat(64);
    const path = `/api/v1/agent/blobs/${sha}`;
    const big = await stream(srv.url, path, {
      method: 'PUT',
      total: BODY_LIMITS.blob + 1,
      chunked: false,
      headers: { authorization: `Bearer ${srv.agentToken}`, 'content-type': 'image/png' },
    });
    expect(big.status).toBe(413);
    expect(big.written).toBeLessThan(32 * 1024 * 1024);
    const anon = await stream(srv.url, path, {
      method: 'PUT',
      total: 32 * 1024 * 1024,
      chunked: true,
      headers: { 'content-type': 'image/png' },
    });
    expect([401, 415]).toContain(anon.status); // refused by the CSRF guard or the token check, unread
    expect(anon.written).toBeLessThan(16 * 1024 * 1024);
  });
});

describe('request body limits (in process)', () => {
  let t: ReturnType<typeof testControl>;
  afterEach(() => t.close());

  it('still accepts normal bodies', async () => {
    t = testControl();
    const cookie = sessionCookie(t.ctl, 'a-long-enough-password');
    const created = await t.call('POST', '/api/v1/tokens', { name: 'x', scope: 'api' }, { authorization: '', cookie });
    expect(created.status).toBe(201);
    const res = await t.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: 'localhost' },
      body: JSON.stringify({ password: 'a-long-enough-password' }),
    });
    expect(res.status).toBe(200);
  });

  it('refuses a login password longer than 1024 characters without hashing it', async () => {
    t = testControl();
    const res = await t.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: 'localhost' },
      body: JSON.stringify({ password: 'p'.repeat(1025) }),
    });
    expect(res.status).toBe(400);
    expect(t.ctl.auth.isFirstStart()).toBe(true);
  });
});

describe('blob quota', () => {
  let t: ReturnType<typeof testControl>;
  afterEach(() => t.close());
  const put = (data: Buffer) =>
    t.app.request(`/api/v1/agent/blobs/${createHash('sha256').update(data).digest('hex')}`, {
      method: 'PUT',
      body: new Uint8Array(data),
      headers: { authorization: `Bearer ${t.agentToken}`, 'content-type': 'application/octet-stream' },
    });

  it('refuses a new blob past the quota with 507 and a clear message; known blobs still answer', async () => {
    t = testControl({ blobQuotaBytes: 3000 });
    const a = Buffer.alloc(2000, 1);
    expect((await put(a)).status).toBe(200);
    const res = await put(Buffer.alloc(2000, 2));
    expect(res.status).toBe(507);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /blob storage is full: .* used\. Raise ROVERQA_BLOB_QUOTA_GB/,
    );
    expect((await put(a)).status).toBe(200); // already stored: idempotent, no new bytes
    expect(t.ctl.blobs.totalBytes).toBe(2000);
  });

  it('logs a refused agent upload (4xx) at warn, with the status', async () => {
    const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    t = testControl({ log: (level, msg, extra) => lines.push({ level, msg, extra }) });
    const res = await t.app.request(`/api/v1/agent/blobs/${'a'.repeat(64)}`, {
      method: 'PUT',
      body: new Uint8Array(Buffer.from('not the hash')),
      headers: { authorization: `Bearer ${t.agentToken}`, 'content-type': 'application/octet-stream' },
    });
    expect(res.status).toBe(400);
    expect(lines.find((l) => l.msg === 'request failed')).toMatchObject({
      level: 'warn',
      extra: { status: 400, caller: expect.stringMatching(/^agent:/) },
    });
  });

  it('keeps a free-space floor on the data disk', async () => {
    t = testControl({ blobMinFreeBytes: Number.MAX_SAFE_INTEGER });
    const res = await put(Buffer.from('x'));
    expect(res.status).toBe(507);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/disk almost full/);
  });

  it('the Control health row warns near the quota and fails once an upload is refused', async () => {
    t = testControl({ blobQuotaBytes: 3000 });
    expect((await put(Buffer.alloc(2800, 1))).status).toBe(200);
    const near = await checkControl(t.ctl.healthDeps);
    expect(near.status).toBe('warn');
    expect(near.metric).toContain('blobs 2.7 KB of 2.9 KB');
    expect(near.fix).toContain('ROVERQA_BLOB_QUOTA_GB');

    expect((await put(Buffer.alloc(300, 2))).status).toBe(507);
    const full = await checkControl(t.ctl.healthDeps);
    expect(full.status).toBe('fail');
    expect(full.detail).toMatch(/uploads refused: blob storage is full: 2\.7 KB of 2\.9 KB used/);
    expect(full.fix).toContain('ROVERQA_BLOB_QUOTA_GB');
  });

  it('the Control health row fails when the free-space floor refuses uploads', async () => {
    t = testControl({ blobMinFreeBytes: Number.MAX_SAFE_INTEGER });
    expect((await put(Buffer.from('x'))).status).toBe(507);
    const row = await checkControl(t.ctl.healthDeps);
    expect(row.status).toBe('fail');
    expect(row.detail).toContain('disk almost full');
    expect(row.fix).toContain('ROVERQA_BLOB_MIN_FREE_GB');
  });

  it('refused uploads log one error line a minute, with a count of the ones in between', async () => {
    const clock = new ManualClock('2026-11-29T10:00:00.000Z');
    const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    t = testControl({ blobQuotaBytes: 10, clock, log: (level, msg, extra) => lines.push({ level, msg, extra }) });
    const failed = () => lines.filter((l) => l.level === 'error' && l.msg === 'request failed');
    for (let i = 0; i < 20; i++) expect((await put(Buffer.alloc(100, i))).status).toBe(507);
    expect(failed()).toHaveLength(1);
    clock.advance(61_000);
    expect((await put(Buffer.alloc(100, 99))).status).toBe(507);
    expect(failed()).toHaveLength(2);
    expect(failed()[1]!.extra).toMatchObject({ status: 507, repeats: 20 });
  });
});

describe('request log', () => {
  it('a refused request names the client address', async () => {
    const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const srv = await serverControl({ log: (level, msg, extra) => lines.push({ level, msg, extra }) });
    try {
      const res = await fetch(`${srv.url}/api/v1/settings`, { headers: { authorization: 'Bearer nope' } });
      expect(res.status).toBe(401);
      const line = lines.find((l) => l.msg === 'request failed');
      expect(line?.extra?.client).toMatch(/127\.0\.0\.1/);
    } finally {
      await srv.cleanup();
    }
  });
});
