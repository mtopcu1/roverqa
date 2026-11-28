// The agent reports the version its image was built with (ROVERQA_VERSION / ROVERQA_GIT_SHA) in hello, not a literal.
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

describe('agent version', () => {
  it('is the build version and commit', async () => {
    vi.stubEnv('ROVERQA_VERSION', '9.9.9');
    vi.stubEnv('ROVERQA_GIT_SHA', 'abc1234def');
    vi.resetModules();
    const { AGENT_VERSION } = await import('../src/transport/client.js');
    expect(AGENT_VERSION).toBe('9.9.9 (abc1234)');
  });
});
