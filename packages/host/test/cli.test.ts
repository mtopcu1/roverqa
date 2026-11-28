// The roverqa-host process: signals. Runs the real CLI from source (tsx); no Docker, no control.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const TSX = join(ROOT, 'node_modules/.bin/tsx');
const CLI = join(ROOT, 'packages/host/src/cli.ts');

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/** Start the CLI, wait for a log line, send a signal; resolves with the exit code and how long the exit took. */
function signalAfter(waitFor: RegExp, signal: NodeJS.Signals, env: Record<string, string>) {
  const state = mkdtempSync(join(tmpdir(), 'roverqa-cli-'));
  dirs.push(state);
  const child = spawn(TSX, ['--conditions=@roverqa/source', CLI, 'run'], {
    env: { PATH: process.env.PATH ?? '', ROVERQA_STATE_DIR: state, ROVERQA_DOCKER_SOCKET: join(state, 'no-docker.sock'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  return new Promise<{ code: number | null; ms: number; out: string }>((resolve, reject) => {
    let sentAt = 0;
    const onData = (d: Buffer) => {
      out += d.toString();
      if (!sentAt && waitFor.test(out)) {
        sentAt = Date.now();
        child.kill(signal);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, ms: sentAt ? Date.now() - sentAt : -1, out }));
    setTimeout(() => child.kill('SIGKILL'), 20_000).unref();
  });
}

describe('roverqa-host process', () => {
  it('SIGTERM while waiting out a fatal error exits at once with 0', async () => {
    // No credential and no join token: fatal, and the CLI waits 60 s before exiting (no crash loop).
    const r = await signalAfter(/no host credential stored/, 'SIGTERM', { ROVERQA_CONTROL_URL: 'http://127.0.0.1:9' });
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(2000);
  }, 25_000);

  it('SIGTERM while reconnecting exits at once with 0', async () => {
    // A join token but control unreachable: the reconnect loop backs off and retries.
    const r = await signalAfter(/connection failed/, 'SIGTERM', {
      ROVERQA_CONTROL_URL: 'http://127.0.0.1:9',
      ROVERQA_JOIN_TOKEN: 'rqj_x',
    });
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(2000);
  }, 25_000);

  it('a bad ROVERQA_AGENT_SHM_MB stops the start with exit 2 and names the variable', async () => {
    const r = await signalAfter(/^$/, 'SIGTERM', { ROVERQA_CONTROL_URL: 'http://127.0.0.1:9', ROVERQA_AGENT_SHM_MB: 'abc' });
    expect(r.code).toBe(2);
    expect(r.out).toContain('ROVERQA_AGENT_SHM_MB');
  }, 25_000);
});
