import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createSeed, DEMO_EMAIL, DEMO_PASSWORD } from '../src/shared/seed.ts';
import { createApp } from './app.ts';
import { Mailer } from './mailer.ts';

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
  return { app, server, call, login };
}

describe('seed', () => {
  test('is deterministic and has the documented size', () => {
    const a = createSeed();
    assert.deepEqual(a, createSeed());
    assert.equal(a.projects.length, 4);
    assert.equal(a.tasks.length, 47);
    assert.equal(a.members.length, 6);
    assert.equal(a.labels.length, 7);
    assert.equal(new Set(a.tasks.map((t) => t.key)).size, 47);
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
    assert.equal((boot.json.tasks as unknown[]).length, 47);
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

describe('projects', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => {
    ctx = await start({ resetEnabled: true });
  });
  after(() => ctx.server.close());

  test('star a project', async () => {
    const token = await ctx.login();
    const starred = await ctx.call('POST', '/api/projects/p3/star', undefined, token);
    assert.equal(starred.status, 201);
    assert.deepEqual(starred.json.starredBy, ['m1']);
  });

  test('rename a project', async () => {
    const token = await ctx.login();
    assert.equal((await ctx.call('PATCH', '/api/projects/p1', { name: ' ' }, token)).status, 422);
    const saved = await ctx.call('PATCH', '/api/projects/p1', { name: 'Website relaunch', description: 'New marketing site.' }, token);
    assert.equal(saved.status, 200);
    assert.equal(saved.json.name, 'Website relaunch');
    assert.equal(saved.json.description, 'New marketing site.');
  });

  test('clear completed tasks', async () => {
    const token = await ctx.login();
    const boot = await ctx.call('GET', '/api/bootstrap', undefined, token);
    const done = (boot.json.tasks as { id: string; projectId: string; status: string }[]).filter(
      (t) => t.projectId === 'p2' && t.status === 'done',
    );
    assert.ok(done.length > 0);
    const res = await ctx.call('DELETE', '/api/projects/p2/completed', undefined, token);
    assert.equal(res.status, 200);
    assert.deepEqual([...(res.json.removed as string[])].sort(), done.map((t) => t.id).sort());
  });
});

describe('tasks', () => {
  let ctx: Awaited<ReturnType<typeof start>>;
  before(async () => {
    ctx = await start({ resetEnabled: true });
  });
  after(() => ctx.server.close());

  test('estimates are validated', async () => {
    const token = await ctx.login();
    assert.equal((await ctx.call('PATCH', '/api/tasks/t3', { estimate: 'soon' }, token)).status, 422);
    const saved = await ctx.call('PATCH', '/api/tasks/t3', { estimate: '6h' }, token);
    assert.equal(saved.status, 200);
    assert.equal(saved.json.estimate, '6h');
  });

  test('edit a description', async () => {
    const token = await ctx.login();
    const saved = await ctx.call('PATCH', '/api/tasks/t3', { description: 'Sticky header with a compact mobile menu.' }, token);
    assert.equal(saved.json.description, 'Sticky header with a compact mobile menu.');
  });

  test('comments update the count', async () => {
    const token = await ctx.login();
    const before = (await ctx.call('GET', '/api/bootstrap', undefined, token)).json.tasks as { id: string; commentCount: number }[];
    const count = before.find((t) => t.id === 't3')!.commentCount;
    assert.equal((await ctx.call('POST', '/api/tasks/t3/comments', { body: 'Looks good.' }, token)).status, 201);
    const after = (await ctx.call('GET', '/api/bootstrap', undefined, token)).json.tasks as { id: string; commentCount: number }[];
    assert.equal(after.find((t) => t.id === 't3')!.commentCount, count + 1);
  });

  test('restore a deleted task', async () => {
    const token = await ctx.login();
    assert.equal((await ctx.call('POST', '/api/tasks/t5/restore', undefined, token)).status, 404);
    assert.equal((await ctx.call('DELETE', '/api/tasks/t5', undefined, token)).status, 200);
    const restored = await ctx.call('POST', '/api/tasks/t5/restore', undefined, token);
    assert.equal(restored.status, 201);
    assert.equal(restored.json.key, 'WEB-5');
    assert.equal(restored.json.title, createSeed().tasks.find((t) => t.id === 't5')!.title);
  });
});

describe('exports', () => {
  test('CSV is ready at once', async () => {
    const ctx = await start({});
    try {
      const token = await ctx.login();
      const job = await ctx.call('POST', '/api/exports', { format: 'csv' }, token);
      assert.equal(job.status, 201);
      assert.equal(job.json.status, 'done');
      const file = await ctx.call('GET', `/api/exports/${job.json.id}/file`, undefined, token);
      assert.equal(file.status, 200);
      assert.match(file.text, /^Key,Title,Project,Status,Priority,Assignee,Due date,Estimate\r\n/);
      assert.equal(file.text.trim().split('\r\n').length, 48);
    } finally {
      ctx.server.close();
    }
  });

  test('PDF reports progress until it is ready', async () => {
    const ctx = await start({});
    let now = 1_000_000;
    ctx.app.store.clock = () => now;
    try {
      const token = await ctx.login();
      const job = await ctx.call('POST', '/api/exports', { format: 'pdf' }, token);
      assert.equal(job.json.status, 'running');
      assert.equal((await ctx.call('GET', `/api/exports/${job.json.id}/file`, undefined, token)).status, 409);
      now += 4000;
      const half = await ctx.call('GET', `/api/exports/${job.json.id}`, undefined, token);
      assert.equal(half.json.status, 'running');
      assert.equal(half.json.progress, 50);
      now += 4000;
      assert.equal((await ctx.call('GET', `/api/exports/${job.json.id}`, undefined, token)).json.status, 'done');
      const file = await ctx.call('GET', `/api/exports/${job.json.id}/file`, undefined, token);
      assert.match(file.text, /^%PDF-1\.4/);
    } finally {
      ctx.server.close();
    }
  });

  test('unknown formats are rejected', async () => {
    const ctx = await start({});
    try {
      assert.equal((await ctx.call('POST', '/api/exports', { format: 'xls' }, await ctx.login())).status, 422);
    } finally {
      ctx.server.close();
    }
  });
});

describe('settings', () => {
  test('save settings and send a confirmation', async () => {
    const mailer = new Mailer(0);
    const ctx = await start({ mailer });
    try {
      const token = await ctx.login();
      assert.equal((await ctx.call('PUT', '/api/me/settings', { dateFormat: 'mdy' }, token)).status, 422);
      const saved = await ctx.call('PUT', '/api/me/settings', { dateFormat: 'ymd', weeklySummary: false }, token);
      assert.equal(saved.status, 200);
      assert.equal(saved.json.dateFormat, 'ymd');
      assert.equal(saved.json.weeklySummary, false);
      assert.equal(mailer.outbox.length, 1);
      assert.equal(mailer.outbox[0]!.to, DEMO_EMAIL);
    } finally {
      ctx.server.close();
    }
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
