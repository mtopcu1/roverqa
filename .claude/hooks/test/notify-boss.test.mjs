// The Notification hook (.claude/hooks/notify-boss.mjs): sends nothing without ROVER_BOSS_WEBHOOK_URL, and with it
// sends one small, scrubbed, truncated event. `pnpm hooks:test`.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { scrub } from '../notify-boss.mjs';

const HOOK = fileURLToPath(new URL('../notify-boss.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

// Fake secrets are assembled at run time so secret scanners don't flag this file.
const GH_TOKEN = ['ghp', '_', 'Zx9'.repeat(12)].join('');
const API_KEY = ['sk', '-ant-api03-', 'Qw7'.repeat(10)].join('');

/** A local HTTP server that records each request. */
async function recorder() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.end('ok');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/hook`;
  return { requests, url, close: () => new Promise((r) => server.close(r)) };
}

/** Runs the hook (asynchronously, so the in-process server can answer) and resolves with its output. */
function runHook(input, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify(input));
  });
}

const input = (message) => ({
  session_id: 'sess-123',
  cwd: REPO_ROOT,
  hook_event_name: 'Notification',
  notification_type: 'permission_prompt',
  message,
});

test('unset ROVER_BOSS_WEBHOOK_URL: sends nothing, prints nothing, exits 0', async () => {
  const srv = await recorder();
  try {
    const r = await runHook(input('Claude needs your permission to use Bash'), { ROVER_BOSS_WEBHOOK_TOKEN: 'x' });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(r.err, '');
    assert.equal(srv.requests.length, 0);
  } finally {
    await srv.close();
  }
});

test('set: posts one scrubbed, truncated permission_wait event with the bearer token', async () => {
  const srv = await recorder();
  try {
    const message = `Claude needs your permission: GH_TOKEN=${GH_TOKEN} key ${API_KEY} ${'x'.repeat(800)}`;
    const r = await runHook(input(message), { ROVER_BOSS_WEBHOOK_URL: srv.url, ROVER_BOSS_WEBHOOK_TOKEN: 'test-token' });
    assert.equal(r.code, 0);
    assert.equal(r.out, '');
    assert.equal(r.err, '');
    assert.equal(srv.requests.length, 1);
    const [req] = srv.requests;
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers.authorization, 'Bearer test-token');
    const body = JSON.parse(req.body);
    assert.deepEqual(Object.keys(body).sort(), ['branch', 'event', 'message', 'repo', 'session']);
    assert.equal(body.event, 'permission_wait');
    assert.equal(body.session, 'sess-123');
    assert.equal(body.repo, 'mtopcu1/roverqa');
    assert.equal(typeof body.branch, 'string');
    assert.ok(body.message.length <= 500, `message is ${body.message.length} characters`);
    assert.ok(body.message.startsWith('Claude needs your permission'));
    assert.ok(!body.message.includes(GH_TOKEN));
    assert.ok(!body.message.includes(API_KEY));
    assert.ok(!body.message.includes('Zx9Zx9'));
    assert.match(body.message, /\[redacted\]/);
  } finally {
    await srv.close();
  }
});

test('set, no token: no Authorization header', async () => {
  const srv = await recorder();
  try {
    await runHook(input('waiting'), { ROVER_BOSS_WEBHOOK_URL: srv.url });
    assert.equal(srv.requests.length, 1);
    assert.equal(srv.requests[0].headers.authorization, undefined);
  } finally {
    await srv.close();
  }
});

test('other notification types send nothing', async () => {
  const srv = await recorder();
  try {
    const r = await runHook({ ...input('idle'), notification_type: 'idle_prompt' }, { ROVER_BOSS_WEBHOOK_URL: srv.url });
    assert.equal(r.code, 0);
    assert.equal(srv.requests.length, 0);
  } finally {
    await srv.close();
  }
});

test('an unreachable or plain-http remote URL never fails the session', async () => {
  for (const url of ['http://127.0.0.1:9/hook', 'http://example.com/hook', 'not a url', 'file:///etc/passwd']) {
    const r = await runHook(input('waiting'), { ROVER_BOSS_WEBHOOK_URL: url });
    assert.equal(r.code, 0, url);
    assert.equal(r.out, '', url);
    assert.equal(r.err, '', url);
  }
});

test('broken stdin never fails the session', async () => {
  const srv = await recorder();
  try {
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [HOOK], { env: { PATH: process.env.PATH, ROVER_BOSS_WEBHOOK_URL: srv.url } });
      child.on('close', (code) => resolve({ code }));
      child.stdin.end('not json');
    });
    assert.equal(r.code, 0);
  } finally {
    await srv.close();
  }
});

test('scrub: tokens, keys and secret assignments', () => {
  const cases = [
    [`token ${GH_TOKEN} end`, GH_TOKEN],
    [`key=${API_KEY}`, API_KEY],
    ['Authorization: Bearer abc.def-123_456', 'abc.def-123_456'],
    ['password: hunter2hunter2', 'hunter2hunter2'],
    ['ROVER_BOSS_WEBHOOK_TOKEN=s3cr3t-value', 's3cr3t-value'],
    ['https://user:pa55word@example.com/x', 'pa55word'],
    [`aws ${['AKIA', 'ABCDEFGHIJKLMNOP'].join('')}`, 'ABCDEFGHIJKLMNOP'],
    [`jwt ${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.')}`, 'eyJzdWIiOiIxIn0'],
    [`blob ${'a1B2c3D4e5'.repeat(4)}`, 'a1B2c3D4e5a1B2c3D4e5'],
    [['-----BEGIN', ' PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'].join(''), 'MIIabc'],
  ];
  for (const [text, secret] of cases) {
    const out = scrub(text);
    assert.ok(!out.includes(secret), `${text} → ${out}`);
    assert.match(out, /\[redacted\]/, text);
  }
  assert.equal(scrub('Claude needs your permission to use Bash'), 'Claude needs your permission to use Bash');
  assert.equal(scrub('packages/dashboard/src/components/FindingsTable.tsx'), 'packages/dashboard/src/components/FindingsTable.tsx');
});
