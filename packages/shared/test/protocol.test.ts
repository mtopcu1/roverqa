import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  ControlMessage,
  controlAccepts,
  DURABLE_AGENT_MESSAGES,
  DURABLE_CONTROL_MESSAGES,
  OPTIONAL_AGENT_FRAMES,
  PROTOCOL_VERSION,
  RECORD_AGENT_FRAMES,
  RPC_METHODS,
} from '../src/index.js';

const ts = '2026-11-24T10:00:00.000Z';

describe('agent ↔ control protocol', () => {
  it('handshake: hello → welcome / reject', () => {
    const hello = AgentMessage.parse({
      v: PROTOCOL_VERSION,
      id: 'm1',
      ts,
      type: 'hello',
      payload: {
        protocol_version: 1,
        agent_id: null,
        agent_name: 'a1',
        agent_version: '0.1.0',
        platform: 'linux-container',
        capabilities: { max_viewport: { width: 1920, height: 1080 }, midscene_version: '1.18.2', claude_cli_version: null },
        resume: { resume_token: null, last_control_seq: 0, pending_upstream: 0 },
      },
    });
    expect(hello.type).toBe('hello');
    const welcome = ControlMessage.parse({
      v: 1,
      id: 'c1',
      ts,
      type: 'welcome',
      payload: {
        protocol_version: 1,
        agent_id: 'agt_abc123',
        connection_id: 'conn1',
        resume_token: 'rt',
        heartbeat_interval_ms: 15000,
        last_agent_seq: 0,
        server_time: ts,
      },
    });
    expect(welcome.type).toBe('welcome');
    expect(
      ControlMessage.parse({
        v: 1,
        id: 'c2',
        ts,
        type: 'reject',
        payload: { code: 'version_unsupported', message: 'x', supported_versions: [1] },
      }).type,
    ).toBe('reject');
  });

  it('welcome lists the durable frames control takes; the agent sends an optional frame only when listed', () => {
    const payload = {
      protocol_version: 1,
      agent_id: 'agt_abc123',
      connection_id: 'conn1',
      resume_token: 'rt',
      heartbeat_interval_ms: 15000,
      last_agent_seq: 0,
      server_time: ts,
    };
    const listed = ControlMessage.parse({
      v: 1,
      id: 'c1',
      ts,
      type: 'welcome',
      payload: { ...payload, accepted_frames: ['step', 'from.the.future'] },
    });
    expect(listed.type === 'welcome' && listed.payload.accepted_frames).toEqual(['step', 'from.the.future']);
    expect(OPTIONAL_AGENT_FRAMES).toEqual(['action.fact', 'verify.attempt', ...RECORD_AGENT_FRAMES]);
    for (const t of OPTIONAL_AGENT_FRAMES) expect([...DURABLE_AGENT_MESSAGES, ...RECORD_AGENT_FRAMES]).toContain(t);
    // An older control sends no list: none of the optional frames, every other frame as before.
    expect(controlAccepts('action.fact', undefined)).toBe(false);
    expect(controlAccepts('step', undefined)).toBe(true);
    expect(controlAccepts('action.fact', ['step'])).toBe(false);
    expect(controlAccepts('action.fact', ['step', 'action.fact'])).toBe(true);
    expect(controlAccepts('verify.attempt', [...DURABLE_AGENT_MESSAGES])).toBe(true);
  });

  it('rejects frames from another protocol version', () => {
    expect(AgentMessage.safeParse({ v: 2, id: 'm', ts, type: 'ack', payload: { up_to_seq: 1 } }).success).toBe(false);
  });

  it('durable messages require seq; non-durable do not', () => {
    expect(AgentMessage.safeParse({ v: 1, id: 'm', ts, type: 'job.accepted', payload: { job_id: 'job_abc123' } }).success).toBe(false);
    expect(AgentMessage.safeParse({ v: 1, id: 'm', ts, seq: 5, type: 'job.accepted', payload: { job_id: 'job_abc123' } }).success).toBe(
      true,
    );
    const types = (u: typeof AgentMessage | typeof ControlMessage) =>
      u.options
        .filter((o) => 'seq' in o.shape)
        .map((o) => o.shape.type.value as string)
        .sort();
    expect(types(AgentMessage)).toEqual([...DURABLE_AGENT_MESSAGES, ...RECORD_AGENT_FRAMES].sort());
    expect(types(ControlMessage)).toEqual([...DURABLE_CONTROL_MESSAGES].sort());
  });

  it('rpc request/response', () => {
    const req = AgentMessage.parse({
      v: 1,
      id: 'm',
      ts,
      type: 'rpc.request',
      payload: { request_id: 'r1', method: 'claim.acquire', params: { job_id: 'job_abc123', area: 'tasks' } },
    });
    if (req.type !== 'rpc.request') throw new Error('type');
    expect(RPC_METHODS[req.payload.method].params.parse(req.payload.params)).toEqual({ job_id: 'job_abc123', area: 'tasks' });
    expect(Object.keys(RPC_METHODS)).toContain('screen.identify');
    const res = ControlMessage.parse({
      v: 1,
      id: 'c',
      ts,
      type: 'rpc.response',
      payload: { request_id: 'r1', ok: false, error: { code: 'unavailable', message: 'busy' } },
    });
    expect(res.type).toBe('rpc.response');
  });
});
