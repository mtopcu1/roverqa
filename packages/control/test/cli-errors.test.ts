// Setup mistakes in control's CLIs (a busy port, a locked data dir, a wrong flag or variable) print one line that
// names the cause and the fix and exit 1 (2 for a wrong flag), instead of a stack or a zod dump.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { controlOptions, parse } from '../src/cli/options.js';
import { Control } from '../src/context.js';
import { HashEmbedder } from '../src/embedder/index.js';
import { startControl } from '../src/server.js';
import { UsageError } from '../src/util/errors.js';
import { startupFailure } from '../src/util/periodic.js';

const KEY = 'e'.repeat(64);
const PKG = fileURLToPath(new URL('..', import.meta.url));
const dirs: string[] = [];
const servers: Server[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'rq-cli-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** The first error a function throws (sync or async). */
async function caught(f: () => unknown): Promise<unknown> {
  try {
    await f();
  } catch (e) {
    return e;
  }
  throw new Error('expected an error');
}

/** A port something already listens on. */
async function busyPort(): Promise<number> {
  const s = createServer();
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as { port: number }).port;
}

function run(cli: string, args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['--conditions=@roverqa/source', '--import', 'tsx', `src/cli/${cli}.ts`, ...args],
      { cwd: PKG, env: { PATH: process.env.PATH ?? '', HOME: tmp(), ROVER_SECRET_KEY: KEY, ...env }, timeout: 30_000 },
      (err, _out, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? null) : 0, stderr }),
    );
  });
}

/** One `roverqa control:` line (plus the usage for a wrong flag), never a stack or a JSON dump. */
function expectOneLine(stderr: string): string {
  const lines = stderr.trim().split('\n');
  expect(lines[0]).toMatch(/^roverqa control: /);
  expect(stderr).not.toMatch(/\n\s+at |"stack"|invalid_type|uncaught/);
  return lines[0]!;
}

describe('control CLI options', () => {
  it('--port sets the listen port and the default public URL hosts and agents get', () => {
    const o = controlOptions({ port: '9001' });
    expect(o.config?.listen?.port).toBe(9001);
    expect(o.config?.public_url).toBe('http://localhost:9001');
  });

  it('a port that is not 1-65535 names the flag or the variable', async () => {
    for (const port of ['abc', '99999', '0', '80.5']) {
      expect(String(await caught(() => controlOptions({ port })))).toContain(`--port must be a port number from 1 to 65535, got "${port}"`);
    }
    vi.stubEnv('ROVERQA_PORT', 'abc');
    expect(String(await caught(() => controlOptions({})))).toContain('ROVERQA_PORT must be a port number from 1 to 65535, got "abc"');
  });

  it('a config file that is not JSON names the file', async () => {
    const file = join(tmp(), 'bad.json');
    writeFileSync(file, '{bad');
    expect(startupFailure(await caught(() => controlOptions({ config: file })), '/d/control.db')).toMatch(
      new RegExp(`^roverqa control: config file ${file} is not valid JSON: .+`),
    );
  });

  it('an unknown flag or a missing value is a usage error', async () => {
    const e = await caught(() => parse({}, ['--bogus']));
    expect(e).toBeInstanceOf(UsageError);
    expect(startupFailure(e, '/d/control.db')).toBe("roverqa control: Unknown option '--bogus'");
    expect(startupFailure(await caught(() => parse({}, ['--data-dir'])), '/d/control.db')).toMatch(
      /^roverqa control: Option '--data-dir <value>' argument missing$/,
    );
  });
});

describe('startupFailure', () => {
  const open = (config: Record<string, unknown>) =>
    new Control({ embedder: new HashEmbedder(), log: () => {}, encryptionKey: KEY, config: { data_dir: tmp(), ...config } });

  it('a port in use names the port and the setting to change', async () => {
    const port = await busyPort();
    const e = await caught(() =>
      startControl({
        embedder: new HashEmbedder(),
        log: () => {},
        encryptionKey: KEY,
        config: { data_dir: tmp() },
        host: '127.0.0.1',
        port,
      }),
    );
    expect(startupFailure(e, '/d/control.db')).toBe(
      `roverqa control: port ${port} on 127.0.0.1 is already in use (EADDRINUSE). Stop the other process on that port, or pick a free port with ROVERQA_PORT or --port.`,
    );
  });

  it('a data dir another control holds says to stop it', async () => {
    const dir = tmp();
    const first = new Control({ embedder: new HashEmbedder(), log: () => {}, encryptionKey: KEY, config: { data_dir: dir } });
    try {
      const line = startupFailure(
        await caught(() => new Control({ embedder: new HashEmbedder(), log: () => {}, encryptionKey: KEY, config: { data_dir: dir } })),
        '/d/control.db',
      );
      expect(line).toMatch(new RegExp(`^roverqa control: data dir ${dir} is in use by another control process .*Stop the other control`));
    } finally {
      first.close();
    }
  });

  it('an invalid config value names the key and its variable, one line, no zod JSON', async () => {
    const line = startupFailure(await caught(() => open({ public_url: 'not a url' })), '/d/control.db');
    expect(line).toMatch(/^roverqa control: invalid config: public_url \(ROVERQA_PUBLIC_URL\): /);
    expect(line).not.toMatch(/[{[]|\n/);
  });

  it('a data dir path with a file in the way says so', async () => {
    const file = join(tmp(), 'file');
    writeFileSync(file, '');
    const line = startupFailure(await caught(() => open({ data_dir: join(file, 'data') })), '/d/control.db');
    expect(line).toMatch(/^roverqa control: can't create the data dir .*\(ENOTDIR\).*ROVERQA_DATA_DIR or --data-dir/);
  });

  it('a bad blob quota is one line naming the variable', async () => {
    const e = await caught(
      () =>
        new Control({
          embedder: new HashEmbedder(),
          log: () => {},
          encryptionKey: KEY,
          dbPath: ':memory:',
          env: { ROVERQA_BLOB_QUOTA_GB: 'lots' },
          config: { data_dir: tmp() },
        }),
    );
    expect(startupFailure(e, '/d/control.db')).toBe(
      'roverqa control: ROVERQA_BLOB_QUOTA_GB must be a number of GB (0 = no limit), got "lots"',
    );
  });

  it('a bug is still a bug: no line, the caller keeps the stack', () => {
    expect(startupFailure(new TypeError('x is undefined'), '/d/control.db')).toBeNull();
  });
});

describe('control CLIs end to end', () => {
  it('start, seed and rebuild-map print one line and exit 1, or 2 with the usage for a wrong flag', async () => {
    const port = await busyPort();
    const data = tmp();
    const [flag, busy, envPort, seed, map] = await Promise.all([
      run('start', ['--bogus']),
      run('start', ['--data-dir', tmp(), '--embedder', 'hash', '--port', String(port)], { ROVERQA_HOST: '127.0.0.1' }),
      run('start', ['--data-dir', tmp(), '--embedder', 'hash'], { ROVERQA_PORT: 'abc' }),
      run('seed', ['--data-dir', tmp(), '--embedder', 'hash', '--dataset', 'nope']),
      run('rebuild-map', ['--data-dir', data, '--embedder', 'hash', '--project', 'prj_nope']),
    ]);
    expect(flag.code).toBe(2);
    expect(expectOneLine(flag.stderr)).toBe("roverqa control: Unknown option '--bogus'");
    expect(flag.stderr).toContain('Usage: control start');

    expect(busy.code).toBe(1);
    expect(expectOneLine(busy.stderr)).toContain(`port ${port} on 127.0.0.1 is already in use`);

    expect(envPort.code).toBe(1);
    expect(expectOneLine(envPort.stderr)).toContain('ROVERQA_PORT must be a port number from 1 to 65535');

    expect(seed.code).toBe(1);
    expect(expectOneLine(seed.stderr)).toMatch(/unknown dataset "nope"; known: .*taskboard/);

    expect(map.code).toBe(1);
    expect(expectOneLine(map.stderr)).toBe('roverqa control: project prj_nope not found; known: none');
  }, 60_000);
});
