// The dashboard build served by control: its files, index.html for client-side routes, and nothing outside it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testControl } from './helpers/control.js';

let base: string;
let t: ReturnType<typeof testControl>;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'roverqa-dash-'));
  mkdirSync(join(base, 'dash', 'assets'), { recursive: true });
  writeFileSync(join(base, 'dash', 'index.html'), '<html>index</html>');
  writeFileSync(join(base, 'dash', 'assets', 'app.js'), 'app()');
  writeFileSync(join(base, 'secret.txt'), 'secret');
  t = testControl({ dashboardDir: join(base, 'dash') });
});
afterAll(() => {
  t.close();
  rmSync(base, { recursive: true, force: true });
});

describe('dashboard static files', () => {
  it('serves its files, and index.html for any other path', async () => {
    const js = await t.app.request('/assets/app.js');
    expect(js.status).toBe(200);
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(await js.text()).toBe('app()');
    const route = await t.app.request('/runs/run_123');
    expect(await route.text()).toBe('<html>index</html>');
    expect(route.headers.get('cache-control')).toBe('no-cache');
  });

  it('never serves a file outside it', async () => {
    for (const p of ['/%2e%2e/secret.txt', '/..%2fsecret.txt', '/assets/%2e%2e%2f%2e%2e%2fsecret.txt']) {
      // A `..` the URL parser resolves first lands on index.html; one it leaves to control is a 404.
      const res = await t.app.request(p);
      expect(res.status === 404 || (await res.clone().text()) === '<html>index</html>').toBe(true);
      expect(await res.text()).not.toContain('secret');
    }
  });

  // Found by paths.fuzz.test.ts: decodeURIComponent threw on a lone `%`, and the request ended in a 500.
  it('answers a path with a broken %-escape with 404, not 500', async () => {
    for (const p of ['/%', '/assets/%zz', '/%e2%82']) expect((await t.app.request(p)).status).toBe(404);
  });
});
