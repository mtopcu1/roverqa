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
    expect(assignRefusal(false, true, 'agt_mock0001')).toBe('agent paused');
    expect(assignRefusal(true, true, 'agt_mock0001')).toBe('agent busy');
    expect(assignRefusal(false, false, 'agt_mock0001')).toBeNull();
  });

  it('refuses a job before control has told the agent its id, instead of inventing one', () => {
    expect(assignRefusal(false, false, null)).toBe('agent has no id from control yet');
    expect(assignRefusal(false, false, 'agt_mock0001')).toBeNull();
  });
});
