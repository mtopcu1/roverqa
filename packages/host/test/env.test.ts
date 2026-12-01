import { describe, expect, it } from 'vitest';
import { parseEnv } from '../src/env.js';

describe('parseEnv', () => {
  const base = { ROVERQA_CONTROL_URL: 'http://control.example:8640' };

  it('applies the defaults', () => {
    expect(parseEnv(base)).toEqual({
      controlUrl: 'http://control.example:8640',
      joinToken: null,
      joinTokenFile: null,
      stateDir: '/var/lib/roverqa-host',
      dockerSocket: '/var/run/docker.sock',
      agentControlUrl: null,
      agentNetwork: null,
      agentShmMb: 1024,
      selfContainer: null,
      warmApps: 1,
    });
  });

  it('reads every variable; empty means unset', () => {
    const o = parseEnv({
      ...base,
      ROVERQA_JOIN_TOKEN: '',
      ROVERQA_JOIN_TOKEN_FILE: '/shared/join-token',
      ROVERQA_AGENT_SHM_MB: '2048',
      ROVERQA_AGENT_NETWORK: 'self',
      ROVERQA_SELF_CONTAINER: 'abc123',
      ROVERQA_WARM_APPS: '0',
    });
    expect(o).toMatchObject({
      joinToken: null,
      joinTokenFile: '/shared/join-token',
      agentShmMb: 2048,
      agentNetwork: 'self',
      selfContainer: 'abc123',
      warmApps: 0,
    });
  });

  it.each(['abc', '-1', '1.5', '17'])('rejects ROVERQA_WARM_APPS=%s', (v) => {
    expect(() => parseEnv({ ...base, ROVERQA_WARM_APPS: v })).toThrow(/ROVERQA_WARM_APPS/);
  });

  it.each(['abc', '0', '-5', '1.5', '1e9'])('rejects ROVERQA_AGENT_SHM_MB=%s', (v) => {
    expect(() => parseEnv({ ...base, ROVERQA_AGENT_SHM_MB: v })).toThrow(/ROVERQA_AGENT_SHM_MB/);
  });

  it('requires ROVERQA_CONTROL_URL as an http(s) URL', () => {
    expect(() => parseEnv({})).toThrow(/ROVERQA_CONTROL_URL/);
    expect(() => parseEnv({ ROVERQA_CONTROL_URL: 'control:8640' })).toThrow(/ROVERQA_CONTROL_URL/);
    expect(() => parseEnv({ ...base, ROVERQA_AGENT_CONTROL_URL: 'nope' })).toThrow(/ROVERQA_AGENT_CONTROL_URL/);
  });
});
