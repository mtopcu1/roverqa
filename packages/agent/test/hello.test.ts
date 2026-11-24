import { AgentMessage, PROTOCOL_VERSION } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { buildHello } from '../src/index.js';

describe('agent stub', () => {
  it('builds a protocol-valid hello for first contact and for resume', () => {
    const first = buildHello(
      { name: 'agent-1', platform: 'linux-container' },
      { agentId: null, resumeToken: null, lastControlSeq: 0, pendingUpstream: 0 },
    );
    expect(first.payload.protocol_version).toBe(PROTOCOL_VERSION);
    const resumed = buildHello(
      { name: 'agent-1', platform: 'linux-container' },
      { agentId: 'agt_demo01', resumeToken: 'rt-1', lastControlSeq: 42, pendingUpstream: 7 },
    );
    expect(AgentMessage.parse(resumed).type).toBe('hello');
    expect(resumed.payload.resume.last_control_seq).toBe(42);
  });
});
