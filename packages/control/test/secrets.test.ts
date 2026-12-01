// Secret store: crypto, key handling, write-only API, log redaction, and secret-free outbox persistence.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ControlMessage, type JobAssignment, PutSecretRequest, SecretMeta } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { Control } from '../src/context.js';
import { decrypt, encrypt, loadSecretKey, maskedHint, parseKey, SecretKeyError } from '../src/credentials/crypto.js';
import { hydrateAssignmentSecrets, stripAssignmentSecrets } from '../src/credentials/outbox.js';
import { REDACTED, Redactor } from '../src/credentials/redact.js';
import { HashEmbedder } from '../src/embedder/index.js';
import { writeAppSecret } from '../src/github/app/credentials.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl, testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { GitHubAppMock } from './helpers/github-app-mock.js';

const VALUE = 'ghp_SuperSecretValue_9f2c';

describe('secret refs', () => {
  it("one resolver: env: from control's env, secret: from the store, else ROVERQA_SECRET_<NAME>", () => {
    const env = { GITHUB_TOKEN: 'a', ROVERQA_SECRET_GH_TOKEN: 'b', EMPTY: '' };
    const t = testControl({ env });
    try {
      const s = t.ctl.secrets;
      expect(s.resolve('env:GITHUB_TOKEN')).toBe('a');
      expect(s.resolve('env:EMPTY')).toBeNull();
      expect(s.resolve('env:MISSING')).toBeNull();
      expect(s.resolve('secret:gh-token')).toBe('b');
      s.putSecret('gh-token', PutSecretRequest.parse({ value: 'c', kind: 'token' }));
      expect(s.resolve('secret:gh-token')).toBe('c');
      expect(s.resolve('ghp_literal')).toBeNull();
    } finally {
      t.close();
    }
  });
});

describe('crypto', () => {
  const key = randomBytes(32);

  it('round-trips and never stores the plaintext', () => {
    const blob = encrypt(key, VALUE, 'a:secret:X');
    expect(blob.includes(Buffer.from(VALUE))).toBe(false);
    expect(decrypt(key, blob, 'a:secret:X')).toBe(VALUE);
    // Fresh nonce each time.
    expect(encrypt(key, VALUE, 'a:secret:X').equals(blob)).toBe(false);
  });

  it('fails with the wrong key, tampered bytes or another row', () => {
    const blob = encrypt(key, VALUE, 'a:secret:X');
    expect(() => decrypt(randomBytes(32), blob, 'a:secret:X')).toThrow();
    const bad = Buffer.from(blob);
    bad[20] = bad[20]! ^ 1;
    expect(() => decrypt(key, bad, 'a:secret:X')).toThrow();
    expect(() => decrypt(key, blob, 'a:secret:Y')).toThrow();
  });

  it('refuses a tampered or truncated GCM tag', () => {
    const blob = encrypt(key, VALUE, 'a:secret:X');
    const flipped = Buffer.from(blob);
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
    expect(() => decrypt(key, flipped, 'a:secret:X')).toThrow();
    // A 4-byte tag in place of the 16-byte one: the framing still reads 16 bytes, which no longer authenticate.
    expect(() => decrypt(key, blob.subarray(0, blob.length - 12), 'a:secret:X')).toThrow();
    // Too short to hold version, nonce and a full tag.
    expect(() => decrypt(key, blob.subarray(0, 1 + 12 + 15), 'a:secret:X')).toThrow(/unknown secret format/);
  });

  it('accepts hex, base64 and long passphrases; rejects short ones with a generation hint', () => {
    const raw = randomBytes(32);
    expect(parseKey(raw.toString('hex'), 'k').equals(raw)).toBe(true);
    expect(parseKey(raw.toString('base64'), 'k').equals(raw)).toBe(true);
    expect(parseKey('a-long-passphrase-of-30-chars!!', 'k')).toHaveLength(32);
    expect(() => parseKey('short', 'k')).toThrow(/openssl rand -base64 32/);
  });

  it('refuses without a key, with a clear error and a hint', () => {
    expect(() => loadSecretKey({ env: {} })).toThrow(SecretKeyError);
    expect(() => loadSecretKey({ env: {} })).toThrow(/openssl rand -base64 32[\s\S]*ROVER_SECRET_KEY=/);
    const dir = mkdtempSync(join(tmpdir(), 'rq-key-'));
    const raw = randomBytes(32);
    writeFileSync(join(dir, 'k'), `${raw.toString('base64')}\n`);
    expect(loadSecretKey({ env: { ROVER_SECRET_KEY_FILE: join(dir, 'k') } }).equals(raw)).toBe(true);
    expect(() => loadSecretKey({ env: { ROVER_SECRET_KEY_FILE: join(dir, 'missing') } })).toThrow(/can't be read/);
    expect(loadSecretKey({ env: { LEGACY: 'x'.repeat(30) }, configRef: 'env:LEGACY' })).toHaveLength(32);
    rmSync(dir, { recursive: true });
  });

  it('shows the last 4 characters, or "local" for short values', () => {
    expect(maskedHint(VALUE)).toBe('••••9f2c');
    expect(maskedHint('EMPTY')).toBe('local');
  });
});

describe('control with a database file', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const open = (key: string | undefined, env?: NodeJS.ProcessEnv) => {
    const saved = { ...process.env };
    if (env) Object.assign(process.env, env);
    try {
      return new Control({
        dbPath: join(dir, 'control.db'),
        embedder: new HashEmbedder(),
        log: () => {},
        config: { data_dir: dir },
        ...(key ? { encryptionKey: key } : {}),
      });
    } finally {
      process.env = saved;
    }
  };

  it('refuses to start without a key and with a different key', () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-ctl-'));
    delete process.env.ROVER_SECRET_KEY;
    delete process.env.ROVERQA_ENCRYPTION_KEY;
    expect(() => open(undefined)).toThrow(SecretKeyError);
    const a = randomBytes(32).toString('hex');
    const ctl = open(a);
    ctl.secrets.putSecret('GITHUB_TOKEN', {
      value: VALUE,
      kind: 'token',
      description: '',
      label: null,
      expires_at: null,
      mask_in_screenshots: true,
    });
    ctl.close();
    expect(() => open(randomBytes(32).toString('hex'))).toThrow(/does not match/);
    const again = open(undefined, { ROVER_SECRET_KEY: a });
    expect(again.secrets.resolve('secret:GITHUB_TOKEN')).toBe(VALUE);
    again.close();
  });

  it('keeps redacting stored values after a restart', () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-ctl-'));
    const key = randomBytes(32).toString('hex');
    const first = open(key);
    first.secrets.putSecret('GITHUB_TOKEN', {
      value: VALUE,
      kind: 'token',
      description: '',
      label: null,
      expires_at: null,
      mask_in_screenshots: true,
    });
    first.store.putProject(fixtures().project);
    first.secrets.put('prj_taskboard', 'demo-user', 'p4ssw0rd-demo', '', true);
    first.close();
    const lines: string[] = [];
    const again = new Control({
      dbPath: join(dir, 'control.db'),
      embedder: new HashEmbedder(),
      log: (l, m, e) => lines.push(JSON.stringify({ l, m, e })),
      config: { data_dir: dir },
      encryptionKey: key,
    });
    again.log('error', `agent said: ${VALUE} and p4ssw0rd-demo`, { detail: [VALUE] });
    again.close();
    const out = lines.join('\n');
    expect(out).toContain(REDACTED);
    expect(out).not.toContain(VALUE);
    expect(out).not.toContain('p4ssw0rd-demo');
  });
});

describe('secrets API', () => {
  let t: ReturnType<typeof testControl>;
  afterEach(() => t.close());

  it('never returns values: put, list, replace, conflict, credentials', async () => {
    t = testControl();
    const put = await t.call('PUT', '/api/v1/settings/secrets/GITHUB_TOKEN', {
      value: VALUE,
      kind: 'token',
      description: 'issues',
      expires_at: '2027-02-06T00:00:00.000Z',
    });
    expect(put.status).toBe(200);
    expect(SecretMeta.parse(put.body)).toMatchObject({ hint: '••••9f2c', kind: 'token', used_by: [] });
    // Referenced from config → used_by, and delete is refused without force.
    t.ctl.settings.update({ brain: { ...t.ctl.settings.get().brain, oauth_token_ref: 'secret:GITHUB_TOKEN' } });
    const list = await t.call('GET', '/api/v1/settings/secrets');
    expect(list.body[0].used_by).toEqual([{ ref: 'secret:GITHUB_TOKEN', path: 'settings.brain.oauth_token_ref', label: 'Brain (Claude)' }]);
    const replaced = await t.call('PUT', '/api/v1/settings/secrets/GITHUB_TOKEN', { value: `${VALUE}-v2`, kind: 'token' });
    expect(replaced.body.created_at).toBe(put.body.created_at);
    const del = await t.call('DELETE', '/api/v1/settings/secrets/GITHUB_TOKEN');
    expect(del.status).toBe(409);
    const cred = await t.call('PUT', '/api/v1/projects/prj_taskboard/credentials/demo-user', { value: 'cred-value-123456' });
    const creds = await t.call('GET', '/api/v1/projects/prj_taskboard/credentials');

    const everything = JSON.stringify([put.body, list.body, replaced.body, del.body, cred.body, creds.body]);
    expect(everything).not.toContain(VALUE);
    expect(everything).not.toContain('SuperSecret');
    expect(everything).not.toContain('cred-value');
    expect((await t.call('DELETE', '/api/v1/settings/secrets/GITHUB_TOKEN?force=true')).status).toBe(200);
    expect(t.ctl.secrets.resolve('secret:GITHUB_TOKEN')).toBeNull();
  });

  it('scrubs a value resolved from an env: ref from log lines', () => {
    const lines: string[] = [];
    t = testControl({ log: (level, msg, extra) => lines.push(JSON.stringify({ level, msg, ...extra })) });
    expect(t.ctl.secrets.resolve('env:ROVERQA_TEST_FOO', { ROVERQA_TEST_FOO: 'supersecret-from-env' })).toBe('supersecret-from-env');
    t.ctl.log('warn', 'vision answered 401 for key supersecret-from-env', { detail: 'Bearer supersecret-from-env' });
    expect(lines.join('\n')).not.toContain('supersecret-from-env');
    expect(lines.at(-1)).toContain('[redacted]');
  });

  it('resolves refs only at the point of use', () => {
    t = testControl();
    t.ctl.secrets.putSecret('VLLM_API_KEY', {
      value: 'EMPTY',
      kind: 'api_key',
      description: '',
      label: null,
      expires_at: null,
      mask_in_screenshots: true,
    });
    expect(t.ctl.secrets.resolve('secret:VLLM_API_KEY')).toBe('EMPTY');
    expect(t.ctl.secrets.resolve('secret:NOPE')).toBeNull();
    expect(t.ctl.secrets.resolve('env:ROVERQA_TEST_UNSET_VAR')).toBeNull();
    expect(t.ctl.secrets.jobSecrets(['secret:VLLM_API_KEY', 'env:X', 'secret:NOPE'])).toEqual([
      { ref: 'secret:VLLM_API_KEY', value: 'EMPTY' },
    ]);
  });
});

describe('log redaction', () => {
  it('scrubs known values and secret-named fields from every log line', () => {
    const lines: string[] = [];
    const t = testControl({ log: (l, m, e) => lines.push(JSON.stringify({ l, m, e })) });
    t.ctl.secrets.putSecret('CLAUDE_CODE_OAUTH_TOKEN', {
      value: VALUE,
      kind: 'token',
      description: '',
      label: null,
      expires_at: null,
      mask_in_screenshots: true,
    });
    t.ctl.secrets.put('prj_taskboard', 'demo-user', 'p4ssw0rd-demo', '', true);
    t.ctl.log('error', `agent said: token ${VALUE} and p4ssw0rd-demo`, {
      detail: { nested: [`x${VALUE}x`] },
      token: 'abc',
      api_key: 'sk-whatever',
      job_id: 'job_1',
    });
    t.close();
    const out = lines.join('\n');
    expect(out).not.toContain(VALUE);
    expect(out).not.toContain('p4ssw0rd-demo');
    expect(out).not.toContain('sk-whatever');
    expect(out).toContain(REDACTED);
    expect(out).toContain('job_1');
  });

  it('never logs or returns the GitHub App private key, a fragment of it, or an installation token', async () => {
    const lines: string[] = [];
    const gh = new GitHubAppMock();
    const t = testControl({ log: (l, m, e) => lines.push(JSON.stringify({ l, m, e })), githubFetch: gh.fetch });
    writeAppSecret(t.ctl.secrets, 'id', gh.appId);
    writeAppSecret(t.ctl.secrets, 'slug', gh.slug);
    writeAppSecret(t.ctl.secrets, 'pem', gh.pem);
    const auth = await t.ctl.githubTokens.getGitHubToken(fixtures().project);
    const pemLine = gh.pem.split('\n')[5]!;
    t.ctl.log('error', `dump ${gh.pem} / line ${pemLine} / ${auth.token}`, { pem: gh.pem, private_key: 'x', detail: [pemLine] });
    const api = JSON.stringify((await t.call('GET', '/api/v1/settings/secrets')).body);
    t.close();
    const out = lines.join('\n');
    const keyLines = gh.pem.split('\n').filter((l) => l && !l.startsWith('-----'));
    expect(keyLines.length).toBeGreaterThan(20);
    for (const leak of [...keyLines, auth.token]) {
      expect(out).not.toContain(leak);
      expect(api).not.toContain(leak);
    }
    expect(api).toContain('GITHUB_APP_PRIVATE_KEY');
  });

  it('redacts errors and leaves unrelated text alone', () => {
    const r = new Redactor();
    r.add('hunter2-secret');
    expect(r.value({ err: new Error('bad hunter2-secret'), n: 3, ok: 'fine' })).toEqual({ err: `bad ${REDACTED}`, n: 3, ok: 'fine' });
  });

  // Found by redaction.fuzz.test.ts: past 8 levels the object was returned as it was, secret fields and values in it.
  it('redacts a value nested deeper than it walks', () => {
    const r = new Redactor();
    r.add('hunter2-secret');
    let v: unknown = { password: 'p4ss', note: 'hunter2-secret' };
    for (let i = 0; i < 12; i++) v = { level: v };
    const out = JSON.stringify(r.value(v));
    expect(out).not.toContain('p4ss');
    expect(out).not.toContain('hunter2-secret');
  });
});

describe('job.assign secrets', () => {
  it('hands the Claude token and credentials to the agent but keeps them out of the persisted outbox', async () => {
    const srv = await serverControl();
    try {
      const ctl = srv.control;
      ctl.secrets.putSecret('CLAUDE_CODE_OAUTH_TOKEN', {
        value: VALUE,
        kind: 'token',
        description: '',
        label: null,
        expires_at: null,
        mask_in_screenshots: true,
      });
      ctl.secrets.put('prj_taskboard', 'demo-user', 'p4ssw0rd-demo', '', true);
      const res = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
      });
      expect(res.status).toBe(201);
      const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
      await agent.connect();
      const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Extract<
        ControlMessage,
        { type: 'job.assign' }
      >;
      expect(assign.payload.secrets).toEqual([{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', value: VALUE }]);
      expect(assign.payload.credentials).toEqual([{ name: 'demo-user', value: 'p4ssw0rd-demo', mask_in_screenshots: true }]);

      const stored = ctl.db.prepare("SELECT message_json FROM agent_outbox WHERE type = 'job.assign'").all() as { message_json: string }[];
      expect(stored).toHaveLength(1);
      expect(stored[0]!.message_json).not.toContain(VALUE);
      expect(stored[0]!.message_json).not.toContain('p4ssw0rd-demo');
      // On resend, values are resolved again from the store.
      const persisted = JSON.parse(stored[0]!.message_json).payload as JobAssignment;
      const resent = hydrateAssignmentSecrets(persisted, ctl.secrets);
      expect(resent.secrets).toEqual(assign.payload.secrets);
      expect(resent.credentials).toEqual(assign.payload.credentials);
      expect(stripAssignmentSecrets(resent).credentials[0]!.value).toBe('');
      await agent.close();
    } finally {
      await srv.cleanup();
    }
  });
});
