import { readdirSync, readFileSync, statSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { errorMessage } from '../src/index.js';

describe('errorMessage', () => {
  it('gives the message of an Error and a readable text for anything else thrown', () => {
    expect(errorMessage(new TypeError('bad input'))).toBe('bad input');
    expect(errorMessage(new Error(''))).toBe('Error');
    expect(errorMessage('timed out')).toBe('timed out');
    expect(errorMessage({ message: 'from a plain object' })).toBe('from a plain object');
    expect(errorMessage({ code: 'ECONNRESET' })).toBe('{"code":"ECONNRESET"}');
    expect(errorMessage(undefined)).toBe('undefined');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(42)).toBe('42');
  });

  it("adds the cause's reason, so a failed fetch says why it failed", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const e = await fetch(`http://127.0.0.1:${port}/`).catch((err: unknown) => err);
    expect(errorMessage(e)).toMatch(new RegExp(`^fetch failed \\(.*ECONNREFUSED 127\\.0\\.0\\.1:${port}\\)$`));
  });

  it('follows at most two causes and skips a reason the message already gives', () => {
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND gpu.internal'), { code: 'ENOTFOUND' });
    expect(errorMessage(new TypeError('fetch failed', { cause: dns }))).toBe('fetch failed (getaddrinfo ENOTFOUND gpu.internal)');
    const codeOnly = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });
    expect(errorMessage(new TypeError('fetch failed', { cause: codeOnly }))).toBe('fetch failed (ECONNREFUSED)');
    const deep = new Error('a', { cause: new Error('b', { cause: new Error('c', { cause: new Error('d') }) }) });
    expect(errorMessage(deep)).toBe('a (b: c)');
    const disk = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    expect(errorMessage(new Error('agent disk full: could not write out.log (ENOSPC)', { cause: disk }))).toBe(
      'agent disk full: could not write out.log (ENOSPC)',
    );
    expect(errorMessage(new Error('wrapped', { cause: 'plain text' }))).toBe('wrapped (plain text)');
  });
});

const PACKAGES = new URL('../../', import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.tsx?$/.test(name) ? [p] : [];
  });
}

const all = readdirSync(PACKAGES)
  .map((pkg) => join(PACKAGES, pkg, 'src'))
  .filter((dir) => {
    try {
      return statSync(dir).isDirectory();
    } catch {
      return false;
    }
  })
  .flatMap(sources);

const matches = (re: RegExp) =>
  all.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, i) => (re.test(line) ? [`${file.slice(PACKAGES.length)}:${i + 1}`] : [])),
  );

describe('one way to turn an error into text and one logger type', () => {
  it('source code uses errorMessage(e), not an `as Error` cast or an instanceof ternary', () => {
    expect(matches(/\(\w+ as Error\)\??\.message|instanceof Error \? \w+\.message : String\(/)).toEqual([]);
  });

  it('the logger signature is declared once (Logger in shared/src/log.ts)', () => {
    expect(matches(/\(level: 'debug' \| 'info' \| 'warn' \| 'error', msg/)).toEqual([]);
  });
});
