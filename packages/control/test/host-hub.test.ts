// The host hub on a real server, driven by a scripted supervisor: an agent container that exits fails its job and
// frees the slot, a supervisor that stops sending frames is closed and shown offline, and a host credential can't say
// hello as another host. The heartbeat check runs on the manual clock, called directly. No sleeps.
import { CloseCode, HOST_WS_PATH, type HostControlMessage, MISSED_HEARTBEATS_OFFLINE } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ManualClock } from '../src/util/clock.js';
import { serverControl } from './helpers/control.js';
import { FakeSupervisor, joinHost } from './helpers/fake-supervisor.js';

const IMAGE = 'registry.example.com/sample-app-rover:1.0.0';
let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

type LogLine = { level: string; msg: string; extra?: Record<string, unknown> };

async function connected(clock?: ManualClock, logs?: LogLine[]) {
  const srv = await serverControl({
    helloTimeoutMs: 500,
    ...(clock ? { clock } : {}),
    ...(logs ? { log: (level: string, msg: string, extra?: Record<string, unknown>) => logs.push({ level, msg, extra }) } : {}),
  });
  cleanup = srv.cleanup;
  const { hostId, credential } = await joinHost(srv.url, srv.apiToken, { name: 'buildbox', max_agents: 1, agent_image: IMAGE });
  const sup = new FakeSupervisor(srv.url, credential, hostId);
  expect((await sup.connect()).type).toBe('host.welcome');
  return { srv, ctl: srv.control, hostId, credential, sup };
}

describe('host hub', () => {
  it('agent.exited fails the job and frees the host slot', async () => {
    const { srv, ctl, hostId, sup } = await connected();
    const startWait = sup.waitFor((m) => m.type === 'agents.start', true);
    const run = await fetch(`${srv.url}/api/v1/projects/prj_taskboard/runs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] }),
    });
    expect(run.status).toBe(201);
    const start = (await startWait) as Extract<HostControlMessage, { type: 'agents.start' }>;
    const jobId = start.payload.agents[0]!.job_id;
    sup.send('agents.started', { request_id: start.payload.request_id, results: [{ job_id: jobId, container_id: 'c1', error: null }] });
    await expect.poll(() => ctl.hosts.get(hostId).agents_running).toBe(1);

    const agentId = (ctl.db.prepare('SELECT agent_id FROM jobs WHERE id = ?').get(jobId) as { agent_id: string }).agent_id;

    sup.send('agent.exited', { job_id: jobId, container_id: 'c1', exit_code: 137, detail: 'killed' });
    await expect.poll(() => ctl.store.job(jobId).status).toBe('failed');
    expect(ctl.store.job(jobId).outcome_summary).toBe('agent container exited with code 137 (killed)');
    expect(ctl.hosts.get(hostId).agents_running).toBe(0);
    expect(ctl.db.prepare('SELECT status FROM agents WHERE id = ?').get(agentId)).toEqual({ status: 'offline' });
  });

  it('a supervisor that misses its heartbeats is closed and its host goes offline', async () => {
    const clock = new ManualClock();
    const { ctl, hostId, sup } = await connected(clock);
    expect(ctl.hosts.get(hostId).status).toBe('online');
    const window = MISSED_HEARTBEATS_OFFLINE * ctl.settings.get().timeouts.heartbeat_ms;

    clock.advance(window);
    ctl.hostHub.checkHeartbeats();
    expect(sup.closeCode).toBeNull();
    expect(ctl.hosts.get(hostId).status).toBe('online');

    const closed = sup.waitClose();
    clock.advance(1);
    ctl.hostHub.checkHeartbeats();
    expect(await closed).toBe(1001);
    expect(ctl.hosts.get(hostId).status).toBe('offline');
  });

  it("refuses a hello that names another host than the credential's", async () => {
    const logs: LogLine[] = [];
    const { srv, credential, hostId } = await connected(undefined, logs);
    const other = await joinHost(srv.url, srv.apiToken, { name: 'other', max_agents: 1, agent_image: IMAGE });
    const imposter = new FakeSupervisor(srv.url, credential, other.hostId);
    const reply = await imposter.connect();
    expect(reply.type).toBe('host.reject');
    expect(await imposter.waitClose()).toBe(CloseCode.badToken);
    // The real host's connection is untouched; the other host never came online.
    expect(srv.control.hosts.get(hostId).status).toBe('online');
    expect(srv.control.hosts.get(other.hostId).status).not.toBe('online');
    // Control's log says why, not only the supervisor, and names the host the credential belongs to.
    expect(logs.filter((l) => l.msg === 'host rejected')).toEqual([
      expect.objectContaining({ level: 'warn', extra: expect.objectContaining({ code: 'bad_token', host_id: hostId }) }),
    ]);
  });

  it('logs a host that connects with a bad credential', async () => {
    const logs: LogLine[] = [];
    const { srv, hostId } = await connected(undefined, logs);
    const bad = new FakeSupervisor(srv.url, 'not-a-host-credential', hostId);
    expect((await bad.connect()).type).toBe('host.reject');
    expect(await bad.waitClose()).toBe(CloseCode.badToken);
    // No credential matched, so no host is named.
    expect(logs.filter((l) => l.msg === 'host rejected')).toEqual([
      expect.objectContaining({ level: 'warn', extra: expect.objectContaining({ code: 'bad_token', host_id: null }) }),
    ]);
  });

  it('a supervisor that hangs up before its hello is not rejected later by the hello timeout', async () => {
    const logs: LogLine[] = [];
    const srv = await serverControl({
      helloTimeoutMs: 50,
      log: (level: string, msg: string, extra?: Record<string, unknown>) => logs.push({ level, msg, extra }),
    });
    cleanup = srv.cleanup;
    const { hostId, credential } = await joinHost(srv.url, srv.apiToken, { name: 'buildbox', max_agents: 1, agent_image: IMAGE });
    const ws = new WebSocket(srv.url.replace(/^http/, 'ws') + HOST_WS_PATH, { headers: { authorization: `Bearer ${credential}` } });
    await new Promise((r) => ws.once('open', r));
    ws.close();
    await expect.poll(() => srv.control.hostHub.isConnected(hostId)).toBe(false);
    // Past the hello timeout: a timer left running would reject (and log) the closed connection.
    await new Promise((r) => setTimeout(r, 150));
    expect(logs.filter((l) => l.msg === 'host rejected')).toEqual([]);
  });
});
