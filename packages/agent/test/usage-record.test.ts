// Every usage record the agent sends is built in one place: ids, time, duration and cost rounding.
import { UsageRecord } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { usageRecord } from '../src/util/usage.js';

const scope = { projectId: 'prj_test0001', agentId: 'agt_mock0001', jobId: 'job_test0001', personaId: null, sessionId: null };

describe('usageRecord', () => {
  it('builds a valid record with the scope, and zero for what the call did not use', () => {
    const r = usageRecord(scope, { source: 'vision', purpose: 'describe', model: 'm', input: 900, output: 10, ms: 3.4 });
    expect(UsageRecord.parse(r)).toEqual(r);
    expect(r).toMatchObject({
      project_id: 'prj_test0001',
      agent_id: 'agt_mock0001',
      job_id: 'job_test0001',
      session_id: null,
      step_id: null,
      vision_endpoint_id: null,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      image_count: 0,
      duration_ms: 3,
      cost_usd: null,
    });
    expect(r.id).toMatch(/^usg_/);
  });

  it('rounds the cost to 6 places, keeps a null cost null, and clamps a negative duration to 0', () => {
    const call = { source: 'brain', purpose: 'brain_turn', model: 'b', input: 1, output: 1, ms: -5 } as const;
    expect(usageRecord(scope, { ...call, costUsd: 0.12345678 }).cost_usd).toBe(0.123457);
    expect(usageRecord(scope, { ...call, costUsd: null }).cost_usd).toBeNull();
    expect(usageRecord(scope, call).duration_ms).toBe(0);
  });
});
