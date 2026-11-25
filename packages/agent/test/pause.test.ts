// Agent pause (dashboard "Pause"): no new jobs until "resume", reported to control as heartbeat status "paused".
import { describe, expect, it } from 'vitest';
import { agentStatus, assignRefusal } from '../src/agent.js';

describe('agent pause', () => {
  it('reports "paused" only without a job; a job in progress still reports busy or stopping', () => {
    expect(agentStatus(null, true)).toBe('paused');
    expect(agentStatus(null, false)).toBe('idle');
    expect(agentStatus({ stopping: false }, true)).toBe('busy');
    expect(agentStatus({ stopping: true }, true)).toBe('stopping');
  });

  it('refuses new jobs while paused or busy', () => {
    expect(assignRefusal(false, true)).toBe('agent paused');
    expect(assignRefusal(true, true)).toBe('agent busy');
    expect(assignRefusal(false, false)).toBeNull();
  });
});
