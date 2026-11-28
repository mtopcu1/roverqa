import { describe, expect, it } from 'vitest';
import { loadAgentConfig } from '../src/config.js';
import { resolveSecretRef } from '../src/util/secrets.js';

describe('secret refs on the agent follow the shared rule', () => {
  it('an env: variable set to the empty string is unset, as on control', () => {
    expect(resolveSecretRef('env:ROVERQA_TEST_KEY', { ROVERQA_TEST_KEY: '' })).toBeNull();
    expect(resolveSecretRef('env:ROVERQA_TEST_KEY', { ROVERQA_TEST_KEY: 'k' })).toBe('k');
  });

  it('an agent token set to the empty string is no token', () => {
    expect(loadAgentConfig(null, { ROVERQA_CONTROL_URL: 'ws://127.0.0.1:9', ROVERQA_AGENT_TOKEN: '' }).token).toBeNull();
    expect(loadAgentConfig(null, { ROVERQA_CONTROL_URL: 'ws://127.0.0.1:9', ROVERQA_AGENT_TOKEN: 't' }).token).toBe('t');
  });
});
