// Outbound GitHub calls are bounded: a GitHub that accepts the connection and never answers fails the call after
// the timeout instead of stalling issue filing (calls are serialised per finding) until undici gives up.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GitHubClient, githubFetch } from '../src/github/client.js';

let server: Server;
let base: string;
beforeAll(async () => {
  server = createServer(() => {}); // never answers
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('GitHub timeouts', () => {
  it('the REST client gives up after its timeout', async () => {
    const client = new GitHubClient('ghp_test', 'example-org/taskboard', undefined, base, 200);
    const started = Date.now();
    await expect(client.branchHead('rover-evidence')).rejects.toThrow(/did not answer within 0\.2 s/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('every other GitHub request goes through githubFetch, with the same bound and headers', async () => {
    const started = Date.now();
    await expect(githubFetch(fetch as never, `${base}/repos/example-org/taskboard`, { method: 'GET', token: 'x' }, 200)).rejects.toThrow(
      /did not answer within 0\.2 s/,
    );
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
