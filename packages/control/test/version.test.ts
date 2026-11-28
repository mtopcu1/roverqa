// The version control reports is the one its image was built with (ROVERQA_VERSION / ROVERQA_GIT_SHA), not a literal.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testControl } from './helpers/control.js';

afterEach(() => vi.unstubAllEnvs());

describe('control version', () => {
  it('GET /health returns the build version and commit', async () => {
    vi.stubEnv('ROVERQA_VERSION', '9.9.9');
    vi.stubEnv('ROVERQA_GIT_SHA', 'abc1234def');
    const t = testControl();
    try {
      expect((await t.app.request('/api/v1/health')).status).toBe(200);
      expect(await (await t.app.request('/api/v1/health')).json()).toMatchObject({ version: '9.9.9 (abc1234)' });
    } finally {
      t.close();
    }
  });
});
