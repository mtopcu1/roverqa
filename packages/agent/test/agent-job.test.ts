// The agent loop around one job: whatever the job does, it ends with a terminal status and frees the agent.
import { describe, expect, it } from 'vitest';
import { agentStatus, assignRefusal, letGoWithin, settleJob } from '../src/agent.js';

describe('a job run that throws', () => {
  it('ends as failed with the reason, and the failed status is sent', async () => {
    const sent: unknown[] = [];
    const logs: { level: string; msg: string }[] = [];
    const r = await settleJob(Promise.reject(new Error('EISDIR: illegal operation on a directory, write')), 'job_test0001', {
      send: (payload) => sent.push(payload),
      log: (level, msg) => logs.push({ level, msg }),
    });
    expect(r).toEqual({
      status: 'failed',
      detail: 'agent error: EISDIR: illegal operation on a directory, write',
      sessions: 0,
      brain: null,
      steps: 0,
    });
    expect(sent).toEqual([{ job_id: 'job_test0001', status: 'failed', detail: r.detail }]);
    expect(logs).toEqual([{ level: 'error', msg: expect.stringMatching(/job job_test0001 threw: EISDIR/) }]);
  });

  it('still settles when the failed status cannot be sent either', async () => {
    const r = await settleJob(Promise.reject(new Error('disk full')), 'job_test0001', {
      send: () => {
        throw new Error('ENOSPC');
      },
      log: () => {},
    });
    expect(r.status).toBe('failed');
  });

  it('passes a normal result through', async () => {
    const done = { status: 'completed' as const, detail: null, sessions: 1, brain: null, steps: 3 };
    expect(await settleJob(Promise.resolve(done), 'job_test0001', { send: () => {}, log: () => {} })).toBe(done);
  });
});

describe('a job that ended while its repro still runs', () => {
  it('keeps the agent from taking a job until that run lets go', () => {
    expect(agentStatus(null, false, true)).toBe('stopping');
    expect(assignRefusal(false, false, 'agt_mock0001', true)).toBe('agent busy');
  });

  it('waits for the left-behind run, and says when it never lets go (the agent then restarts)', async () => {
    expect(await letGoWithin(Promise.resolve(), 50)).toBe(true);
    expect(await letGoWithin(new Promise(() => {}), 50)).toBe(false);
  });
});
