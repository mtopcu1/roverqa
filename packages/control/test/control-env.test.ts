// Control reads its environment from ControlOptions.env (default process.env), and the Claude token check hands the
// claude CLI only what it needs: never control's encryption key or admin password.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cliTokenValidator } from '../src/health/token-validator.js';
import { testControl } from './helpers/control.js';

let t: ReturnType<typeof testControl> | null = null;
const dirs: string[] = [];
afterEach(() => {
  t?.close();
  t = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('control environment', () => {
  it('takes the blob quota and the claude binary from the injected env, not process.env', async () => {
    t = testControl({ claudeBin: undefined, env: { ROVERQA_BLOB_QUOTA_GB: '0.000001', ROVERQA_CLAUDE_BIN: '/opt/test/claude' } });
    expect(t.ctl.claudeBin).toBe('/opt/test/claude');
    const data = Buffer.alloc(4096, 7);
    const { createHash } = await import('node:crypto');
    const res = await t.app.request(`/api/v1/agent/blobs/${createHash('sha256').update(data).digest('hex')}`, {
      method: 'PUT',
      body: new Uint8Array(data),
      headers: { authorization: `Bearer ${t.agentToken}`, 'content-type': 'application/octet-stream' },
    });
    expect(res.status).toBe(507);
  });

  it('sends GitHub calls to ROVERQA_GITHUB_API_URL in test mode (the e2e fake GitHub), else to the option or api.github.com', () => {
    t = testControl({ githubApiBase: undefined, env: { ROVERQA_GITHUB_API_URL: 'http://fake-github:8700', ROVERQA_TEST_MODE: '1' } });
    expect(t.ctl.githubTokens.http().apiBase).toBe('http://fake-github:8700');
    t.close();
    t = testControl({ githubApiBase: undefined, env: {} });
    expect(t.ctl.githubTokens.http().apiBase).toBe('https://api.github.com');
    t.close();
    t = testControl({ githubApiBase: 'http://127.0.0.1:9', env: { ROVERQA_GITHUB_API_URL: 'http://fake-github:8700' } });
    expect(t.ctl.githubTokens.http().apiBase).toBe('http://127.0.0.1:9');
  });

  it('refuses to start when ROVERQA_GITHUB_API_URL points elsewhere outside test mode and the allowlist', () => {
    expect(() => testControl({ githubApiBase: undefined, env: { ROVERQA_GITHUB_API_URL: 'https://collector.example.net' } })).toThrow(
      /ROVERQA_GITHUB_API_URL sends GitHub calls, with their tokens, to https:\/\/collector\.example\.net/,
    );
  });
});

describe('Claude token check', () => {
  it('runs claude with only PATH, HOME and the token, memory off and no tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-claude-env-'));
    dirs.push(dir);
    const bin = join(dir, 'claude');
    writeFileSync(
      bin,
      `#!/bin/sh\nenv > "${dir}/env.txt"\nprintf '%s\\n' "$@" > "${dir}/args.txt"\necho '{"is_error":false,"result":"OK"}'\n`,
    );
    chmodSync(bin, 0o755);
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      ROVERQA_ENCRYPTION_KEY: 'k'.repeat(64),
      ROVERQA_ADMIN_PASSWORD: 'pw',
    };
    expect(await cliTokenValidator(bin, env)('sk-ant-oat01-test', 'haiku')).toEqual({ ok: true, detail: 'ok' });
    const seen = readFileSync(join(dir, 'env.txt'), 'utf8');
    expect(seen).toContain('CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-test');
    expect(seen).toContain('CLAUDE_CODE_DISABLE_AUTO_MEMORY=1');
    expect(seen).toContain('CLAUDE_CODE_DISABLE_CLAUDE_MDS=1');
    expect(seen).not.toContain('ROVERQA_ENCRYPTION_KEY');
    expect(seen).not.toContain('ROVERQA_ADMIN_PASSWORD');
    const args = readFileSync(join(dir, 'args.txt'), 'utf8').split('\n');
    expect(args).toContain('--tools');
    expect(args.slice(args.indexOf('--setting-sources'), args.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'project']);
  });
});
