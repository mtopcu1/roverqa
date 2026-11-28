// The control test suite never talks to the real GitHub, even on a machine with a GitHub token in its environment
// (CI runs without network, C13; a developer's token must never leave in a unit test).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('hermetic control tests', () => {
  it('the test environment has no GitHub token', () => {
    expect(process.env.GITHUB_TOKEN).toBeUndefined();
    expect(process.env.GH_TOKEN).toBeUndefined();
  });

  it('a test control never calls api.github.com, even with a token set', async () => {
    vi.stubEnv('GITHUB_TOKEN', 'ghp_not_a_real_token');
    const hosts: string[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      hosts.push(url.host);
      if (url.hostname.endsWith('github.com')) throw new Error(`test called ${url.host}`);
      return real(input, init);
    });
    const t = testControl();
    try {
      await seedFixtures(t.ctl, fixtures());
      const sync = await t.call('POST', `/api/v1/projects/${fixtures().project.id}/findings/sync-issues`);
      expect(sync.status).toBeLessThan(500);
      const check = await t.call('POST', '/api/v1/health/run', { check_id: `github:${fixtures().project.id}` });
      expect(check.status).toBe(200);
      expect(hosts.filter((h) => h.endsWith('github.com'))).toEqual([]);
    } finally {
      t.close();
    }
  });
});
