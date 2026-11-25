// One app instance per job, end to end over the agent WebSocket: the assignment carries the instance, a job waits
// while every instance is held, and a job that ends or is rejected frees its instance for the next one.
import type { AppInstance, ControlMessage, ProjectConfig } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Assign = Extract<ControlMessage, { type: 'job.assign' }>;
let srv: Srv;

const ONLY: AppInstance = {
  id: 'app-1',
  url: 'http://app-1:8080',
  reset_url: 'http://app-1:8080/__reset',
  reset_command: null,
  serves: 'all',
};

beforeEach(async () => {
  srv = await serverControl({ helloTimeoutMs: 2000, log: () => {} });
  const p = srv.control.store.project('prj_taskboard');
  srv.control.store.putProject({ ...p, target: { ...p.target, app_mode: 'next_to_rover', instances: [ONLY] } } as ProjectConfig);
});
afterEach(async () => {
  await srv.cleanup();
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(srv.url + path, {
    method,
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: test reads loosely; contract tests validate shapes.
  return { status: res.status, body: (await res.json()) as any };
};

const mode = { kind: 'discovery', end: { kind: 'manual' } };

describe('one app instance per job over the agent protocol', () => {
  it('two agents, one instance: the second job waits until the first ends, then gets the same app', async () => {
    const run = await api('POST', '/api/v1/projects/prj_taskboard/runs', {
      fleet: [
        { persona_id: 'per_explorer', mode },
        { persona_id: 'per_explorer', mode },
      ],
    });
    expect(run.status).toBe(201);
    const a1 = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'a1' });
    const a2 = new FakeAgent({ url: srv.url, token: srv.agentToken, name: 'a2' });
    await a1.connect();
    const first = (await a1.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Assign;
    expect(first.payload.app).toEqual({ instance_id: 'app-1', url: ONLY.url, reset: { url: ONLY.reset_url, command: null } });
    expect(srv.control.store.job(first.payload.job.id).app_instance).toEqual({ id: 'app-1', url: ONLY.url });

    await a2.connect();
    await a2.heartbeat('idle');
    expect(a2.received.some((m) => m.type === 'job.assign')).toBe(false);
    const ids = srv.control.db.prepare('SELECT id FROM jobs WHERE run_id = ? AND id != ?').all(run.body.id, first.payload.job.id) as {
      id: string;
    }[];
    const queued = srv.control.store.job(ids[0]!.id);
    expect(queued).toMatchObject({ status: 'queued', agent_id: null });
    expect((await api('GET', '/api/v1/projects/prj_taskboard/app-instances')).body).toMatchObject({
      instances: [{ instance: { id: 'app-1' }, job: { id: first.payload.job.id } }],
      waiting_jobs: 1,
    });

    // The first job ends: its instance is free, the waiting job takes it (on whichever agent is idle first).
    await a1.acked(a1.durable('job.accepted', { job_id: first.payload.job.id }));
    const isNext = (m: ControlMessage) => m.type === 'job.assign' && m.payload.job.id === queued.id;
    const next = Promise.race([a1.waitFor(isNext), a2.waitFor(isNext)]);
    await a1.acked(a1.durable('job.status', { job_id: first.payload.job.id, status: 'completed', detail: null }));
    await a2.heartbeat('idle');
    const second = (await next) as Assign;
    expect(second.payload.app?.instance_id).toBe('app-1');
    // The ended job keeps its instance as a record.
    expect(srv.control.store.job(first.payload.job.id)).toMatchObject({ status: 'completed', app_instance: { id: 'app-1' } });
    await a1.close();
    await a2.close();
  });

  it('a rejected job goes back to the queue without its instance', async () => {
    await api('POST', '/api/v1/projects/prj_taskboard/runs', { fleet: [{ persona_id: 'per_explorer', mode }] });
    const a = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await a.connect();
    const assign = (await a.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Assign;
    await a.acked(a.durable('job.rejected', { job_id: assign.payload.job.id, reason: 'agent paused' }));
    expect(srv.control.store.job(assign.payload.job.id)).toMatchObject({ status: 'queued', agent_id: null });
    expect(srv.control.store.job(assign.payload.job.id).app_instance ?? null).toBeNull();
    expect(srv.control.appInstances.list('prj_taskboard').instances[0]!.job).toBeNull();
    await a.close();
  });
});
