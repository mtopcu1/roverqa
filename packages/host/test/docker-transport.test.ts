// The unix-socket transport against a tiny fake engine: API version negotiation (Docker 24 speaks 1.43; Docker 29
// rejects anything below 1.44).
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pickApiVersion, unixTransport } from '../src/docker.js';

describe('Docker API version', () => {
  it('speaks 1.43 unless the engine requires more', () => {
    expect(pickApiVersion({ ApiVersion: '1.43', MinAPIVersion: '1.12' })).toBe('1.43');
    expect(pickApiVersion({ ApiVersion: '1.47', MinAPIVersion: '1.24' })).toBe('1.43');
    expect(pickApiVersion({ ApiVersion: '1.52', MinAPIVersion: '1.44' })).toBe('1.44');
    expect(pickApiVersion({})).toBe('1.43');
  });

  let server: Server | null = null;
  let dir = '';
  afterEach(async () => {
    if (server) await new Promise((r) => server!.close(r));
    server = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function fakeEngine(min: string): Promise<{ sock: string; paths: string[] }> {
    dir = mkdtempSync(path.join(tmpdir(), 'rq-docker-'));
    const sock = path.join(dir, 'docker.sock');
    const paths: string[] = [];
    server = createServer((req, res) => {
      paths.push(req.url!);
      if (req.url === '/version') return res.end(JSON.stringify({ ApiVersion: '1.52', MinAPIVersion: min }));
      const v = /^\/v(\d+\.\d+)\//.exec(req.url!)?.[1];
      if (!v || Number(v.split('.')[1]) < Number(min.split('.')[1])) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ message: `client version ${v} is too old` }));
      }
      res.end('OK');
    });
    await new Promise<void>((r) => server!.listen(sock, r));
    return { sock, paths };
  }

  it('negotiates once with GET /version, then uses the engine minimum', async () => {
    const { sock, paths } = await fakeEngine('1.44');
    const t = unixTransport(sock, 5_000);
    expect((await t('GET', '/_ping')).status).toBe(200);
    expect((await t('GET', '/containers/json')).status).toBe(200);
    expect(paths).toEqual(['/version', '/v1.44/_ping', '/v1.44/containers/json']);
  });
});
