import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createSeed, DEMO_EMAIL, DEMO_PASSWORD } from '../src/shared/seed.ts';
import { createApp } from './app.ts';

async function start(options: Parameters<typeof createApp>[0]) {
  const app = createApp(options);
  const server: Server = createServer((req, res) => void app.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json, text };
  };
  const login = async () => (await call('POST', '/api/login', { email: DEMO_EMAIL, password: DEMO_PASSWORD })).json.token as string;
  return { server, call, login };
}

describe('seed', () => {
  test('is deterministic and has the documented size', () => {
    const a = createSeed();
    assert.deepEqual(a, createSeed());
    assert.equal(a.projects.length, 3);
    assert.equal(a.tasks.length, 40);
    assert.equal(a.members.length, 5);
    assert.equal(new Set(a.tasks.map((t) => t.key)).size, 40);
  });

  test('returns independent copies', () => {
    const a = createSeed();
    a.tasks[0]!.title = 'changed';
    assert.notEqual(createSeed().tasks[0]!.title, 'changed');
  });

  test('references resolve', () => {
    const s = createSeed();
    const ids = (xs: { id: string }[]) => new Set(xs.map((x) => x.id));
    const members = ids(s.members);
    const labels = ids(s.labels);
    const projects = ids(s.projects);
    for (const t of s.tasks) {
      assert.ok(projects.has(t.projectId), t.id);
      if (t.assigneeId) assert.ok(members.has(t.assigneeId), t.id);
      for (const l of t.labelIds) assert.ok(labels.has(l), t.id);
      for (const c of t.comments) assert.ok(members.has(c.authorId), c.id);
    }
  });
});

describe('api', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => {
    ctx = await start({ resetEnabled: true });
  });
  after(() => ctx.server.close());

  test('health check', async () => {
    assert.deepEqual((await ctx.call('GET', '/healthz')).json, { ok: true });
  });

  test('sign in', async () => {
    assert.equal((await ctx.call('POST', '/api/login', { email: DEMO_EMAIL, password: 'wrong' })).status, 401);
    assert.equal((await ctx.call('GET', '/api/bootstrap')).status, 401);
    const token = await ctx.login();
    const boot = await ctx.call('GET', '/api/bootstrap', undefined, token);
    assert.equal(boot.status, 200);
    assert.equal((boot.json.tasks as unknown[]).length, 40);
    assert.equal(boot.json.today, '2026-11-20');
  });

  test('create a task', async () => {
    const token = await ctx.login();
    const missing = await ctx.call('POST', '/api/tasks', { projectId: 'p1', title: '  ' }, token);
    assert.equal(missing.status, 422);
    assert.ok((missing.json.fields as Record<string, string>).title);
    const created = await ctx.call('POST', '/api/tasks', { projectId: 'p2', title: 'Write release notes' }, token);
    assert.equal(created.status, 201);
    assert.equal(created.json.key, 'MOB-15');
    assert.equal(created.json.status, 'todo');
  });

  test('invite and remove members', async () => {
    const token = await ctx.login();
    assert.equal((await ctx.call('POST', '/api/members', { email: 'not-an-email', role: 'member' }, token)).status, 422);
    assert.equal((await ctx.call('POST', '/api/members', { email: DEMO_EMAIL, role: 'member' }, token)).status, 422);
    const invited = await ctx.call('POST', '/api/members', { email: 'casey.nguyen@example.com', role: 'viewer' }, token);
    assert.equal(invited.status, 201);
    assert.equal(invited.json.name, 'Casey Nguyen');
    assert.equal(invited.json.status, 'invited');
    assert.equal((await ctx.call('DELETE', '/api/members/m1', undefined, token)).status, 409);
    assert.equal((await ctx.call('DELETE', `/api/members/${invited.json.id}`, undefined, token)).status, 200);
  });

  test('reset restores the seed and signs everyone out', async () => {
    const token = await ctx.login();
    await ctx.call('POST', '/api/tasks', { projectId: 'p1', title: 'Temporary' }, token);
    await ctx.call('DELETE', '/api/tasks/t2', undefined, token);
    assert.equal((await ctx.call('POST', '/__reset')).status, 200);
    assert.equal((await ctx.call('GET', '/api/bootstrap', undefined, token)).status, 401);
    const boot = await ctx.call('GET', '/api/bootstrap', undefined, await ctx.login());
    assert.deepEqual(boot.json.tasks, createSeed().tasks);
  });

  test('unknown API routes return 404 JSON', async () => {
    const res = await ctx.call('GET', '/api/nope');
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'Not found.');
  });
});

describe('reset switch', () => {
  test('POST /__reset is off by default', async () => {
    const ctx = await start({});
    try {
      assert.equal((await ctx.call('POST', '/__reset')).status, 404);
    } finally {
      ctx.server.close();
    }
  });
});

describe('static files', () => {
  test('serves assets and falls back to index.html for app routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'taskboard-dist-'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>TaskBoard</title>');
    writeFileSync(join(dir, 'favicon.svg'), '<svg/>');
    const ctx = await start({ staticDir: dir });
    try {
      const page = await ctx.call('GET', '/tasks/t3');
      assert.equal(page.status, 200);
      assert.match(page.text, /<title>TaskBoard<\/title>/);
      assert.equal((await ctx.call('GET', '/favicon.svg')).text, '<svg/>');
      assert.equal((await ctx.call('GET', '/assets/missing.js')).status, 404);
      assert.match((await ctx.call('GET', '/../../etc/passwd')).text, /<title>TaskBoard<\/title>/);
    } finally {
      ctx.server.close();
    }
  });
});
