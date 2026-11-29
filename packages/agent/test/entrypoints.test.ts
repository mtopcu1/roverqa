// The agent image's entrypoints (deploy/app-entrypoint.sh, deploy/agent-entrypoint.sh), run with stub commands: the
// app under test runs as its own user without the agent's secrets, and the agent drops root to `node`. The real
// users and /proc are checked live (docs/app-modes.md#check-the-app-cant-read-the-agent).
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const DEPLOY = join(import.meta.dirname, '../../../deploy');
const SECRETS = {
  ROVERQA_AGENT_TOKEN: 'rqa_agent_secret',
  CLAUDE_CODE_OAUTH_TOKEN: 'claude_secret',
  ROVERQA_VISION_API_KEY: 'vision_secret',
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rq-entry-'));
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  // `id -u` → FAKE_UID; `id -u <user>` → known users only.
  stub(
    'id',
    'if [ $# -eq 1 ]; then echo "$FAKE_UID"; exit 0; fi\ncase "$2" in app) echo 1001;; node) echo 1000;; root) echo 0;; *) exit 1;; esac',
  );
  stub('getent', 'echo "$2:x:1001:1001::/home/$2:/usr/sbin/nologin"');
  // Records its arguments, then runs the command after `--`.
  stub('setpriv', `echo "$*" >> "${dir}/setpriv.log"\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"`);
  stub('node', 'exit 0'); // readiness check: the app answers at once
  stub('chown', `echo "$*" >> "${dir}/chown.log"`);
  stub('chmod', `echo "$*" >> "${dir}/chmod.log"`);
  stub('roverqa-agent-entrypoint', `env > "${dir}/agent-entry.env"\necho "$*" > "${dir}/agent-entry.args"`);
  stub('roverqa-agent', `env > "${dir}/agent.env"\necho "$*" > "${dir}/agent.args"`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(script: string, uid: number, env: Record<string, string> = {}) {
  const r = spawnSync('sh', [join(DEPLOY, script), 'run', '--once'], {
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      FAKE_UID: String(uid),
      HOME: '/root',
      ROVERQA_MIDSCENE_DIR: `${dir}/midscene`,
      ...SECRETS,
      ...env,
    },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout + r.stderr };
}
const read = (f: string) => readFileSync(join(dir, f), 'utf8');
/**
 * The app-entrypoint starts the app in the background (through setpriv as root), so the script can exit before the
 * app's side has written anything. Poll for `f` until it exists and is not empty, and fail clearly at the deadline.
 */
function waitForFile(f: string, timeoutMs = 5000): string {
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    if (existsSync(join(dir, f))) {
      const text = read(f);
      if (text !== '') return text;
    }
    if (Date.now() >= deadline) throw new Error(`${f} was not written within ${timeoutMs} ms`);
    Atomics.wait(pause, 0, 0, 10);
  }
}
/** The app runs in the background: wait for the env snapshot it writes. */
function appEnv(): string {
  waitForFile('app.env.done');
  return read('app.env');
}
const appStart = () => ({
  ROVERQA_APP_START: `env > ${dir}/app.env; echo done > ${dir}/app.env.done`,
  ROVERQA_APP_URL: 'http://localhost:8080',
});

describe('roverqa-app-entrypoint', () => {
  it('as root: runs the app as `app` without the secrets, then hands over to the agent entrypoint', () => {
    const r = run('app-entrypoint.sh', 0, appStart());
    expect(r.code).toBe(0);
    expect(waitForFile('setpriv.log')).toMatch(/^--reuid=app --regid=app --init-groups --no-new-privs --bounding-set=-all -- sh -c /m);
    const env = appEnv();
    for (const v of Object.values(SECRETS)) expect(env).not.toContain(v);
    expect(env).toMatch(/^HOME=\/home\/app$/m);
    expect(env).toMatch(/^USER=app$/m);
    expect(read('agent-entry.args').trim()).toBe('run --once');
    expect(read('agent-entry.env')).toContain(SECRETS.ROVERQA_AGENT_TOKEN); // the agent keeps its token
    expect(r.out).toContain('as user app');
  });

  it('refuses to run the app as root or as the agent user', () => {
    for (const user of ['root', 'node', 'nobody-here']) {
      const r = run('app-entrypoint.sh', 0, { ...appStart(), ROVERQA_APP_USER: user });
      expect(r.code).toBe(2);
      expect(r.out).toContain('must be an existing user other than root and node');
    }
  });

  it('not started as root: warns that the app shares the agent user, and still keeps the secrets out of its env', () => {
    const r = run('app-entrypoint.sh', 1000, appStart());
    expect(r.code).toBe(0);
    expect(r.out).toContain('WARNING: started as uid 1000');
    const env = appEnv(); // the app has run, so setpriv would have logged by now
    expect(existsSync(join(dir, 'setpriv.log'))).toBe(false);
    for (const v of Object.values(SECRETS)) expect(env).not.toContain(v);
  });

  it('without ROVERQA_APP_START starts no app', () => {
    const r = run('app-entrypoint.sh', 0);
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, 'setpriv.log'))).toBe(false);
    expect(read('agent-entry.args').trim()).toBe('run --once');
  });
});

describe('roverqa-agent-entrypoint', () => {
  it('as root: drops to node with its own HOME and no way back', () => {
    const r = run('agent-entrypoint.sh', 0);
    expect(r.code).toBe(0);
    expect(read('setpriv.log').trim()).toBe(
      '--reuid=node --regid=node --init-groups --no-new-privs --bounding-set=-all -- roverqa-agent run --once',
    );
    expect(read('agent.env')).toMatch(/^HOME=\/home\/node$/m);
    expect(read('agent.args').trim()).toBe('run --once');
  });

  it('as root: makes the buffer and Midscene directories private to node', () => {
    const buffer = join(dir, 'buffer');
    execFileSync('mkdir', ['-m', '0755', buffer]);
    run('agent-entrypoint.sh', 0, { ROVERQA_BUFFER_DIR: buffer });
    const midscene = join(dir, 'midscene');
    expect(read('chown.log').trim().split('\n')).toEqual([`node:node ${buffer}`, `node:node ${midscene}`]);
    expect(read('chmod.log').trim().split('\n')).toEqual([`0700 ${buffer}`, `0700 ${midscene}`]);
    expect(existsSync(midscene)).toBe(true);
    expect(read('agent.env')).toContain(`ROVERQA_MIDSCENE_DIR=${midscene}`);
  });

  it('as node: runs the agent directly', () => {
    const r = run('agent-entrypoint.sh', 1000);
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, 'setpriv.log'))).toBe(false);
    expect(read('agent.args').trim()).toBe('run --once');
  });
});

describe('agent image', () => {
  const dockerfile = readFileSync(join(DEPLOY, 'agent.Dockerfile'), 'utf8');
  it('has an `app` user apart from `node`, a private buffer directory and starts as root', () => {
    expect(dockerfile).toMatch(/useradd --system --uid 1001 --gid app/);
    expect(dockerfile).toMatch(/chmod 0700 \/var\/lib\/roverqa \/var\/lib\/roverqa\/buffer \/home\/node/);
    expect(dockerfile.match(/^USER .*/gm)).toEqual(['USER root']);
  });
  it('app images built on it add no USER line', () => {
    for (const f of ['agent-taskboard.Dockerfile', 'agent-app.Dockerfile'])
      expect(readFileSync(join(DEPLOY, f), 'utf8')).not.toMatch(/^USER /m);
  });
});
