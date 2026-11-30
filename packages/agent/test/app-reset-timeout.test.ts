// A reset URL that accepts the connection and never answers fails the reset after the timeout, on both paths that
// reset the app (session start and every repro attempt), instead of waiting for undici's 5-minute header timeout.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultResetApp } from '../src/app-reset.js';

let server: Server;
let url: string;
beforeAll(async () => {
  server = createServer(() => {}); // never answers
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/reset`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

describe('app reset timeout', () => {
  it('defaultResetApp (used by sessions and the repro runner) gives up after its timeout', async () => {
    const started = Date.now();
    await expect(defaultResetApp({ url, command: null }, 200)).rejects.toThrow(/no answer within 0\.2 s/);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
