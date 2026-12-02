import { describe, expect, it } from 'vitest';
import {
  AgentLaunch,
  appHealthKey,
  HealthCheck,
  HOST_PROTOCOL_VERSION,
  HostControlMessage,
  HostMessage,
  InfraError,
} from '../src/index.js';

const ts = '2026-12-02T10:00:00.000Z';
const frame = (type: string, payload: unknown) => ({ v: HOST_PROTOCOL_VERSION, id: 'm1', ts, type, payload });
const target = { key: 'net:http://app-1:8080', url: 'http://app-1:8080/health', inside_agent: false };
const result = {
  key: target.key,
  url: target.url,
  status: 'error',
  http_status: null,
  reason: 'ECONNREFUSED',
  latency_ms: null,
  checked_at: ts,
  via: 'probe',
  trigger: 'interval',
};

describe('app health contract', () => {
  it('one key per app: scheme, host and port, whatever the path or case', () => {
    expect(appHealthKey('at_url', 'http://App-1:8080/health')).toBe('net:http://app-1:8080');
    expect(appHealthKey(undefined, 'http://app-1:8080/')).toBe(appHealthKey('next_to_rover', 'http://app-1:8080/ready'));
  });

  it('localhost inside the agent container is another app than localhost on the network', () => {
    expect(appHealthKey('inside_agent', 'http://localhost:8080')).toBe('inside:http://localhost:8080');
    expect(appHealthKey('inside_agent', 'http://localhost:8080')).not.toBe(appHealthKey('at_url', 'http://localhost:8080'));
  });

  it('control sends the apps to watch and asks for a check now', () => {
    expect(HostControlMessage.parse(frame('apps.watch', { targets: [target], interval_ms: 60_000 })).type).toBe('apps.watch');
    expect(HostControlMessage.parse(frame('apps.check', { request_id: 'r1', keys: [target.key] })).type).toBe('apps.check');
    expect(HostControlMessage.safeParse(frame('apps.watch', { targets: [{ ...target, url: 'not a url' }], interval_ms: 1 })).success).toBe(
      false,
    );
  });

  it('a supervisor reports what it found, for a round or a request', () => {
    expect(HostMessage.parse(frame('apps.health', { request_id: null, results: [result] })).type).toBe('apps.health');
    expect(HostMessage.parse(frame('apps.health', { request_id: 'r1', results: [] })).type).toBe('apps.health');
    expect(HostMessage.safeParse(frame('apps.health', { request_id: null, results: [{ ...result, via: 'control' }] })).success).toBe(false);
  });

  it('older frames still parse: a launch without an app', () => {
    const launch = { job_id: 'job_0001', agent_name: 'a', agent_token: 't', control_url: 'http://control:8640', env: {} };
    expect(AgentLaunch.parse(launch).app).toBeUndefined();
    expect(AgentLaunch.parse({ ...launch, app: target }).app).toEqual(target);
  });

  it('an agent that cannot reach the app at job start reports a typed error with service app', () => {
    const e = InfraError.parse({
      service: 'app',
      kind: 'network',
      http_status: null,
      provider_message: 'ECONNREFUSED',
      endpoint: 'http://app-1:8080',
      at: ts,
    });
    expect(e.service).toBe('app');
  });

  it('a Health row may name who checked it and the projects that use the app', () => {
    const row = {
      id: 'target:net:http://app-1:8080',
      kind: 'target',
      name: 'Target app · app-1:8080',
      status: 'ok',
      detail: 'answered 200',
      metric: '12 ms',
      fix: null,
      checked_at: ts,
      duration_ms: 0,
    };
    expect(HealthCheck.parse(row).source).toBeUndefined();
    const full = HealthCheck.parse({
      ...row,
      source: { by: 'host', name: 'gpu-box', at: ts },
      used_by: [{ project_id: 'prj_0001', name: 'Shop' }],
    });
    expect(full.source?.name).toBe('gpu-box');
    expect(full.used_by).toHaveLength(1);
  });
});
