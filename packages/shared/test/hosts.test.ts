import { describe, expect, it } from 'vitest';
import {
  Agent,
  CreateHostRequest,
  HOST_PROTOCOL_VERSION,
  HostControlMessage,
  HostJoinRequest,
  HostMessage,
  id,
  MANUAL_HOST_ID,
  UpdateHostRequest,
} from '../src/index.js';

const ts = '2026-11-24T10:00:00.000Z';
const frame = (type: string, payload: unknown) => ({ v: HOST_PROTOCOL_VERSION, id: 'm1', ts, type, payload });
const resources = {
  cpu_count: 8,
  cpu_load_pct: 12.5,
  mem_total_mb: 16_000,
  mem_used_mb: 4_000,
  disk_total_mb: 500_000,
  disk_free_mb: 200_000,
  measured_at: ts,
};
const docker = { reachable: true, version: '28.3.1', image_present: true, error: null };

describe('hosts contract', () => {
  it('the manual pseudo-host id is a valid host id', () => {
    expect(id('host').safeParse(MANUAL_HOST_ID).success).toBe(true);
  });

  it('hosts can not be created or joined as the manual pseudo-host', () => {
    expect(CreateHostRequest.safeParse({ name: 'x', platform: 'manual' }).success).toBe(false);
    expect(CreateHostRequest.parse({ name: 'x', platform: 'docker' })).toEqual({
      name: 'x',
      platform: 'docker',
      max_agents: 1,
      agent_image: null,
    });
    expect(HostJoinRequest.safeParse({ join_token: 'rqj_x', hostname: 'h', platform: 'manual', supervisor_version: '0.1.0' }).success).toBe(
      false,
    );
  });

  it('max agents is bounded', () => {
    expect(UpdateHostRequest.safeParse({ max_agents: -1 }).success).toBe(false);
    expect(UpdateHostRequest.safeParse({ max_agents: 65 }).success).toBe(false);
    expect(UpdateHostRequest.parse({ draining: true })).toEqual({ draining: true });
  });

  it('supervisor handshake and status frames parse', () => {
    const hello = HostMessage.parse(
      frame('host.hello', {
        protocol_version: 1,
        host_id: 'hst_abc123',
        supervisor_version: '0.1.0',
        platform: 'docker',
        hostname: 'box',
        resources,
        docker,
        containers: [{ container_id: 'c1', job_id: 'job_abc123', image: 'img', state: 'running', exit_code: null }],
      }),
    );
    expect(hello.type).toBe('host.hello');
    const welcome = HostControlMessage.parse(
      frame('host.welcome', {
        protocol_version: 1,
        host_id: 'hst_abc123',
        config: { host_name: 'box', max_agents: 2, draining: false, agent_image: 'img', heartbeat_interval_ms: 15_000 },
        keep_job_ids: ['job_abc123'],
        server_time: ts,
      }),
    );
    expect(welcome.type).toBe('host.welcome');
    expect(HostMessage.parse(frame('host.status', { resources, docker, containers: [] })).type).toBe('host.status');
  });

  it('agents.start carries one launch per job and needs at least one', () => {
    const launch = { job_id: 'job_abc123', agent_name: 'box-1', agent_token: 'rqa_x', control_url: 'http://control:8640', env: {} };
    expect(HostControlMessage.parse(frame('agents.start', { request_id: 'r1', image: 'img', agents: [launch] })).type).toBe('agents.start');
    expect(HostControlMessage.safeParse(frame('agents.start', { request_id: 'r1', image: 'img', agents: [] })).success).toBe(false);
    expect(
      HostControlMessage.safeParse(frame('agents.start', { request_id: 'r1', image: 'img', agents: [{ ...launch, control_url: 'nope' }] }))
        .success,
    ).toBe(false);
  });

  it('rejects frames of another protocol version', () => {
    expect(HostMessage.safeParse({ ...frame('host.status', { resources, docker, containers: [] }), v: 2 }).success).toBe(false);
  });
});

describe('Agent', () => {
  const agent = {
    id: 'agt_01HZXK7Q0000000000000000',
    name: 'buildbox-3',
    platform: 'linux-container',
    version: '0.1.0',
    status: 'offline',
    current_job_id: null,
    last_heartbeat_at: ts,
    created_at: ts,
  };
  it('a single-use agent whose container is gone carries when it finished; older payloads without it still parse', () => {
    expect(Agent.parse({ ...agent, finished_at: ts }).finished_at).toBe(ts);
    expect(Agent.parse({ ...agent, finished_at: null }).finished_at).toBeNull();
    expect(Agent.parse(agent).finished_at).toBeUndefined();
    expect(Agent.safeParse({ ...agent, finished_at: 'yesterday' }).success).toBe(false);
  });
});
