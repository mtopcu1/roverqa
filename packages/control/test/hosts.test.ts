// Hosts & enrollment: join tokens, revoke, scheduling onto hosts (max / drain / health), container reconcile.
// The service tests drive Hosts directly with a recording HostLink and a ManualClock; the socket test at the end runs
// a scripted supervisor and a FakeAgent against a real server. Waits are on a frame, a close or a polled condition;
// only the checks that something does *not* happen give the server a short moment.
import {
  type AgentContainer,
  CloseCode,
  HOST_JOIN_PATH,
  HOST_PROTOCOL_VERSION,
  HOST_WS_PATH,
  type Host,
  type HostControlMessage,
  type HostDocker,
  type HostMessage,
  type HostResources,
  JOIN_TOKEN_TTL_MS,
  MANUAL_HOST_ID,
  MISSED_HEARTBEATS_OFFLINE,
  SUPPORTED_HOST_PROTOCOL_VERSIONS,
} from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { HostLink } from '../src/hosts/hosts.js';
import { DOCKER_DOWN_GRACE_MS, HOST_LOST_MS, START_TIMEOUT_MS } from '../src/hosts/hosts.js';
import { OUTPUT_TAIL_MAX } from '../src/util/agent-output.js';
import { ManualClock } from '../src/util/clock.js';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl, testControl, VISION } from './helpers/control.js';

// biome-ignore lint/suspicious/noExplicitAny: tests read recorded payloads loosely; the hub validates real frames.
type Sent = { hostId: string; type: HostControlMessage['type']; payload: any };

const IMAGE = 'registry.example.com/sample-app-rover:1.0.0';
const resources = (t: string): HostResources => ({
  cpu_count: 8,
  cpu_load_pct: 12,
  mem_total_mb: 16_000,
  mem_used_mb: 4_000,
  disk_total_mb: 200_000,
  disk_free_mb: 120_000,
  measured_at: t,
});
const dockerOk: HostDocker = { reachable: true, version: '27.3.1', image_present: true, error: null };

/** A HostLink that records frames instead of sending them. */
class RecordingLink implements HostLink {
  connected = new Set<string>();
  sent: Sent[] = [];
  disconnected: string[] = [];
  isConnected(hostId: string) {
    return this.connected.has(hostId);
  }
  send: HostLink['send'] = (hostId, type, payload) => {
    if (!this.connected.has(hostId)) return false;
    this.sent.push({ hostId, type, payload });
    return true;
  };
  disconnect(hostId: string) {
    this.disconnected.push(hostId);
    this.connected.delete(hostId);
  }
  of(type: Sent['type']) {
    return this.sent.filter((s) => s.type === type);
  }
}

let cleanup: (() => unknown) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

/** `reserve`: the project's reserve_verification_slots. Placement tests use 0 (every slot); the reserve has its own. */
function setup({ reserve = 0, supervisorImage }: { reserve?: number; supervisorImage?: string } = {}) {
  const clock = new ManualClock();
  const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  const t = testControl({
    clock,
    log: (level, msg, extra) => logs.push({ level, msg, ...(extra ? { extra } : {}) }),
    ...(supervisorImage ? { supervisorImage } : {}),
  });
  cleanup = t.close;
  appPerAgent(t.ctl);
  t.ctl.store.putProject({ ...t.ctl.store.project('prj_taskboard'), reserve_verification_slots: reserve });
  // Placement tests aren't about the vision endpoint's Max parallel (its own block below).
  t.ctl.settings.update({ vision_endpoints: [{ ...VISION, max_concurrent_agents: 50 }] });
  const link = new RecordingLink();
  t.ctl.hosts.link = link;
  const now = () => clock.now().toISOString();

  /** Create via the API, join, connect, hello + a clean doctor report. */
  const enroll = async (name: string, max: number, opts: { image?: string | null; docker?: HostDocker } = {}) => {
    clock.advance(1); // distinct created_at: ties on free slots go to the older host
    const created = await t.call('POST', '/api/v1/hosts', { name, platform: 'docker', max_agents: max, agent_image: opts.image ?? IMAGE });
    expect(created.status).toBe(201);
    const id = created.body.host.id as string;
    t.ctl.hosts.join({
      join_token: created.body.join_token.secret,
      hostname: `${name}.local`,
      platform: 'docker',
      supervisor_version: '0.1.0',
    });
    link.connected.add(id);
    t.ctl.hosts.onHello(id, {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: id,
      supervisor_version: '0.1.0',
      platform: 'docker',
      hostname: `${name}.local`,
      resources: resources(now()),
      docker: opts.docker ?? dockerOk,
      containers: [],
    });
    t.ctl.hosts.onDoctorResult(id, link.of('doctor.run').at(-1)?.payload.request_id ?? 'x', {
      ran_at: now(),
      status: 'ok',
      checks: [{ check: 'docker', status: 'ok', detail: 'reachable', fix: null }],
    });
    return id;
  };

  const startRun = (n: number) =>
    t.call('POST', '/api/v1/projects/prj_taskboard/runs', {
      fleet: Array.from({ length: n }, () => ({ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } })),
    });

  const starts = (hostId?: string) => link.of('agents.start').filter((s) => !hostId || s.hostId === hostId);
  const job = (id: string) => t.ctl.store.job(id);
  const tokenOf = (agentId: string) =>
    (t.ctl.db.prepare('SELECT token_id FROM agents WHERE id = ?').get(agentId) as { token_id: string }).token_id;
  const revoked = (agentId: string) => t.ctl.auth.token(tokenOf(agentId))!.revoked_at !== null;
  return { t, clock, link, logs, enroll, startRun, starts, job, now, tokenOf, revoked };
}

describe('join tokens', () => {
  it('create returns a pending host, a 60-minute token and a docker command with both filled in', async () => {
    const { t, clock } = setup();
    const r = await t.call('POST', '/api/v1/hosts', { name: 'buildbox', platform: 'docker', max_agents: 2 });
    expect(r.status).toBe(201);
    expect(r.body.host.status).toBe('pending');
    expect(r.body.join_token.secret).toMatch(/^rqj_/);
    expect(Date.parse(r.body.join_token.expires_at) - clock.now().getTime()).toBe(JOIN_TOKEN_TTL_MS);
    expect(r.body.command).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
    expect(r.body.command).toContain(`ROVERQA_JOIN_TOKEN='${r.body.join_token.secret}'`);
    expect(r.body.command).toContain(`ROVERQA_CONTROL_URL='http://localhost:8640'`);
  });

  it('is single use and exchanged for a revocable host credential', async () => {
    const { t } = setup();
    const r = await t.call('POST', '/api/v1/hosts', { name: 'buildbox', platform: 'docker' });
    const join = { join_token: r.body.join_token.secret, hostname: 'buildbox.local', platform: 'docker', supervisor_version: '0.1.0' };
    const first = await t.call('POST', HOST_JOIN_PATH, join, { authorization: '' });
    expect(first.status).toBe(200);
    expect(first.body.host_id).toBe(r.body.host.id);
    expect(first.body.credential).toMatch(/^rqh_/);
    expect(t.ctl.hosts.verifyCredential(first.body.credential)).toEqual({ status: 'ok', hostId: r.body.host.id });

    const again = await t.call('POST', HOST_JOIN_PATH, join, { authorization: '' });
    expect(again.status).toBe(401);
    const host = (await t.call('GET', `/api/v1/hosts/${r.body.host.id}`)).body;
    expect(host.enrolled_at).not.toBeNull();
    expect(host.hostname).toBe('buildbox.local');
    // An enrolled host gets no new join token.
    expect((await t.call('POST', `/api/v1/hosts/${r.body.host.id}/join-token`)).status).toBe(409);
  });

  it('expires after 60 minutes; a new token replaces the old one', async () => {
    const { t, clock } = setup();
    const r = await t.call('POST', '/api/v1/hosts', { name: 'buildbox', platform: 'docker' });
    const id = r.body.host.id;
    const join = (token: string) =>
      t.call(
        'POST',
        HOST_JOIN_PATH,
        { join_token: token, hostname: 'h', platform: 'docker', supervisor_version: '0.1.0' },
        { authorization: '' },
      );
    clock.advance(JOIN_TOKEN_TTL_MS);
    expect((await join(r.body.join_token.secret)).status).toBe(401);
    expect((await t.call('GET', `/api/v1/hosts/${id}`)).body.problem.message).toBe('the join token expired');

    const fresh = await t.call('POST', `/api/v1/hosts/${id}/join-token`);
    expect(fresh.status).toBe(200);
    expect((await join(r.body.join_token.secret)).status).toBe(401);
    clock.advance(JOIN_TOKEN_TTL_MS - 1);
    expect((await join(fresh.body.join_token.secret)).status).toBe(200);
  });

  it('rejects a token used from another platform', async () => {
    const { t } = setup();
    const r = await t.call('POST', '/api/v1/hosts', { name: 'win', platform: 'windows-native', max_agents: 1 });
    const res = await t.call(
      'POST',
      HOST_JOIN_PATH,
      { join_token: r.body.join_token.secret, hostname: 'h', platform: 'docker', supervisor_version: '0.1.0' },
      { authorization: '' },
    );
    expect(res.status).toBe(400);
    expect((await t.call('POST', '/api/v1/hosts', { name: 'win2', platform: 'windows-native', max_agents: 2 })).status).toBe(400);
  });
});

describe('scheduling onto hosts', () => {
  it('never starts more agents than max_agents; a finished job frees its slot once the container is gone', async () => {
    const { t, link, enroll, startRun, starts, job, clock, revoked } = setup();
    const hostId = await enroll('buildbox', 2);
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.status).toBe('online');
    expect((await startRun(3)).status).toBe(201);

    expect(starts()).toHaveLength(2);
    const s0 = starts()[0]!.payload;
    expect(s0.image).toBe(IMAGE);
    expect(s0.agents[0].control_url).toBe('http://localhost:8640');
    expect(s0.agents[0].agent_token).toMatch(/^rqa_/);
    const placed = starts().map((s) => s.payload.agents[0].job_id as string);
    for (const j of placed) expect(job(j).status).toBe('assigned');
    const host = (await t.call('GET', `/api/v1/hosts/${hostId}`)).body;
    expect(host.agents_running).toBe(2);
    expect(host.agent_ids).toEqual(placed.map((j) => job(j).agent_id));

    // Containers came up; the first job finishes.
    t.ctl.hosts.onAgentsStarted(hostId, [
      { job_id: placed[0]!, container_id: 'c1', error: null },
      { job_id: placed[1]!, container_id: 'c2', error: null },
    ]);
    const a0 = job(placed[0]!).agent_id!;
    t.ctl.runs.onJobStatus(a0, placed[0]!, 'completed', 'done');
    // The slot is `stopping` until the container exits: it still holds capacity.
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.agents_running).toBe(1);
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(2);
    expect(revoked(a0)).toBe(false); // the agent may still flush its last frames

    // The finished container exits on its own: its agent token is revoked and the third job starts.
    t.ctl.hosts.onAgentExited(hostId, placed[0]!, 0, null);
    expect(revoked(a0)).toBe(true);
    expect(job(placed[0]!).status).toBe('completed');
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(3);
    expect(link.of('agents.stop')).toHaveLength(0);

    // A finished container that doesn't exit is stopped after the stop grace (+ slack).
    const a1 = job(placed[1]!).agent_id!;
    t.ctl.runs.onJobStatus(a1, placed[1]!, 'completed', 'done');
    t.ctl.hosts.tick();
    expect(link.of('agents.stop')).toHaveLength(0);
    clock.advance(t.ctl.settings.get().timeouts.stop_grace_ms + 30_000);
    t.ctl.hosts.tick();
    expect(link.of('agents.stop').at(-1)!.payload.job_ids).toEqual([placed[1]]);
  });

  it('lists the slots in use with their jobs and announces every change live (host.updated)', async () => {
    const { t, enroll, startRun, starts, job, clock, now } = setup();
    const events: Host[] = [];
    t.ctl.bus.tap((projectId, e) => {
      if (e.type === 'host.updated') {
        expect(projectId).toBeNull(); // global: every project's feed
        events.push(e.host);
      }
    });
    const hostId = await enroll('buildbox', 2);
    expect(events.at(-1)).toMatchObject({ id: hostId, status: 'online', slots: [] });

    const seen = events.length;
    await startRun(3);
    const placed = starts().map((s) => s.payload.agents[0].job_id as string);
    const view = (await t.call('GET', `/api/v1/hosts/${hostId}`)).body as Host;
    expect(view.slots).toEqual(
      placed.map((j) => ({
        job_id: j,
        agent_id: job(j).agent_id,
        state: 'starting',
        container_id: null,
        started_at: expect.any(String),
        project_id: 'prj_taskboard',
        run_id: job(j).run_id,
        kind: 'discovery',
        persona_id: 'per_explorer',
        finding_id: null,
        label: 'Discovery',
      })),
    );
    expect(events.length).toBeGreaterThan(seen);
    expect(events.at(-1)!.slots).toHaveLength(2);

    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: placed[0]!, container_id: 'c1', error: null }]);
    expect(events.at(-1)!.slots![0]).toMatchObject({ state: 'running', container_id: 'c1' });

    // A heartbeat that changes nothing but resources stays quiet.
    const quiet = events.length;
    clock.advance(15_000);
    t.ctl.hosts.onStatus(hostId, {
      resources: resources(now()),
      docker: dockerOk,
      containers: [{ container_id: 'c1', job_id: placed[0]!, image: IMAGE, state: 'running', exit_code: null }],
    });
    expect(events.length).toBe(quiet);

    // Job ends → stopping; container gone → the slot disappears and the waiting job takes it.
    t.ctl.runs.onJobStatus(job(placed[0]!).agent_id!, placed[0]!, 'completed', 'done');
    expect(events.at(-1)!.slots!.find((s) => s.job_id === placed[0])!.state).toBe('stopping');
    t.ctl.hosts.onAgentExited(hostId, placed[0]!, 0, null);
    t.ctl.runs.tick();
    expect(events.at(-1)!.slots!.map((s) => s.job_id)).toEqual([placed[1], starts().at(-1)!.payload.agents[0].job_id]);

    // Settings changes are announced too.
    await t.call('PATCH', `/api/v1/hosts/${hostId}`, { max_agents: 4 });
    expect(events.at(-1)!.max_agents).toBe(4);
  });

  it('max_agents changes apply live: raising starts waiting jobs, lowering never stops running ones', async () => {
    const { t, link, enroll, startRun, starts, job } = setup();
    const hostId = await enroll('buildbox', 1);
    await startRun(4);
    expect(starts()).toHaveLength(1);

    // Raise: the supervisor gets the new config and the waiting jobs start at once, up to the new limit.
    const raised = await t.call('PATCH', `/api/v1/hosts/${hostId}`, { max_agents: 3 });
    expect(raised.body.max_agents).toBe(3);
    expect(link.of('host.config').at(-1)!.payload.config).toMatchObject({ max_agents: 3 });
    expect(starts()).toHaveLength(3);
    const placed = starts().map((s) => s.payload.agents[0].job_id as string);
    t.ctl.hosts.onAgentsStarted(
      hostId,
      placed.map((j, i) => ({ job_id: j, container_id: `c${i}`, error: null })),
    );

    // Lower below what runs: nothing is stopped, nothing new starts.
    await t.call('PATCH', `/api/v1/hosts/${hostId}`, { max_agents: 1 });
    expect(link.of('agents.stop')).toHaveLength(0);
    for (const j of placed) expect(job(j).status).not.toBe('failed');
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.agents_running).toBe(3);

    // Two finish and their containers go: still at the limit (1 running), so the fourth job keeps waiting.
    for (const j of placed.slice(0, 2)) {
      t.ctl.runs.onJobStatus(job(j).agent_id!, j, 'completed', 'done');
      t.ctl.hosts.onAgentExited(hostId, j, 0, null);
    }
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(3);
    // The last one finishes: the slot frees and the fourth job starts.
    t.ctl.runs.onJobStatus(job(placed[2]!).agent_id!, placed[2]!, 'completed', 'done');
    t.ctl.hosts.onAgentExited(hostId, placed[2]!, 0, null);
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(4);
  });

  it('a draining host finishes running jobs but takes no new ones', async () => {
    const { t, enroll, startRun, starts } = setup();
    const hostId = await enroll('buildbox', 1);
    await t.call('PATCH', `/api/v1/hosts/${hostId}`, { draining: true });
    await startRun(1);
    expect(starts()).toHaveLength(0);
    const patched = await t.call('PATCH', `/api/v1/hosts/${hostId}`, { draining: false });
    expect(patched.body.draining).toBe(false);
    expect(starts()).toHaveLength(1);
  });

  it('skips unhealthy hosts (image missing, docker unreachable, doctor failing, max 0) and picks the one with most free slots', async () => {
    const { t, link, enroll, startRun, starts, now } = setup();
    const noImage = await enroll('noimage', 4, { docker: { ...dockerOk, image_present: false } });
    const noDocker = await enroll('nodocker', 4, {
      docker: { reachable: false, version: null, image_present: null, error: 'connect ENOENT' },
    });
    const zero = await enroll('zero', 0);
    const small = await enroll('small', 1);
    const big = await enroll('big', 3);
    const doctorFail = await enroll('doctorfail', 8);
    t.ctl.hosts.onDoctorResult(doctorFail, 'later', {
      ran_at: now(),
      status: 'fail',
      checks: [{ check: 'claude cli', status: 'fail', detail: 'not found', fix: 'Install the Claude CLI in the agent image.' }],
    });

    const list = (await t.call('GET', '/api/v1/hosts')).body as { id: string; status: string; problem: { fix: string } | null }[];
    const byId = new Map(list.map((h) => [h.id, h]));
    expect(byId.get(noImage)!.status).toBe('degraded');
    expect(byId.get(noImage)!.problem!.fix).toContain('docker pull');
    expect(byId.get(noDocker)!.problem!.fix).toContain('/var/run/docker.sock');
    expect(byId.get(doctorFail)!.problem!.fix).toBe('Install the Claude CLI in the agent image.');

    await startRun(4);
    expect(starts().map((s) => s.hostId)).toEqual([big, big, small, big]);
    expect(starts(zero)).toHaveLength(0);
    // Unplaced jobs stay queued.
    expect(link.of('agents.start')).toHaveLength(4);
  });

  it('a container that fails to start sends the job back to the queue and holds the host', async () => {
    const { t, enroll, startRun, starts, job, revoked } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id;
    // The container gets the app's URL from the project (roverqa-agent run refuses to start without one).
    const ready = t.ctl.store.project('prj_taskboard').target.ready;
    expect(starts()[0]!.payload.agents[0].env).toEqual(ready.kind === 'url' ? { ROVERQA_APP_URL: ready.url } : {});
    expect(ready.kind).toBe('url');
    const agentId = job(jobId).agent_id!;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: jobId, container_id: null, error: 'pull access denied' }]);
    expect(job(jobId).status).toBe('queued');
    const host = (await t.call('GET', `/api/v1/hosts/${hostId}`)).body;
    expect(host.status).toBe('degraded');
    expect(host.problem.message).toContain('pull access denied');
    expect(revoked(agentId)).toBe(true);
    expect(starts()).toHaveLength(1);
  });

  it('the fix for an unreachable Docker follows the error: a permission problem, or a socket to mount at its path', async () => {
    const { t, enroll } = setup();
    const denied = await enroll('denied', 1, {
      docker: { reachable: false, version: null, image_present: null, error: 'connect EACCES /var/run/docker.sock' },
    });
    const custom = await enroll('custom', 1, {
      docker: { reachable: false, version: null, image_present: null, error: 'connect ENOENT /run/custom/docker.sock' },
    });
    const fix = async (id: string) => (await t.call('GET', `/api/v1/hosts/${id}`)).body.problem.fix as string;
    expect(await fix(denied)).toMatch(/permission/i);
    expect(await fix(denied)).not.toContain('-v /var/run/docker.sock');
    expect(await fix(custom)).toContain('-v /var/run/docker.sock:/run/custom/docker.sock');
  });

  it('a container that did not start for a reason other than the image does not blame the image', async () => {
    const { t, enroll, startRun, starts } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id;
    t.ctl.hosts.onAgentsStarted(hostId, [
      {
        job_id: jobId,
        container_id: null,
        error: 'network roverqa not found. Set ROVERQA_AGENT_NETWORK on the host to an existing network',
      },
    ]);
    const host = (await t.call('GET', `/api/v1/hosts/${hostId}`)).body;
    expect(host.problem.message).toContain('ROVERQA_AGENT_NETWORK');
    expect(host.problem.fix).not.toMatch(/check the agent image/i);
  });

  it('a job whose container failed to start is placed on another host, and that host keeps its slot', async () => {
    const { t, link, enroll, startRun, starts, job, now } = setup();
    const a = await enroll('first', 2);
    const b = await enroll('second', 1);
    await startRun(1);
    expect(starts(a)).toHaveLength(1);
    const jobId = starts(a)[0]!.payload.agents[0].job_id as string;

    // The start on A fails: the job goes back to the queue and is placed on B in the same tick.
    expect(() => t.ctl.hosts.onAgentsStarted(a, [{ job_id: jobId, container_id: null, error: 'pull access denied' }])).not.toThrow();
    expect(starts(b)).toHaveLength(1);
    expect(job(jobId).status).toBe('assigned');
    const agentOnB = job(jobId).agent_id!;
    expect(starts(b)[0]!.payload.agents[0].job_id).toBe(jobId);
    const hostB = (await t.call('GET', `/api/v1/hosts/${b}`)).body;
    expect(hostB.agents_running).toBe(1);
    expect(hostB.agent_ids).toEqual([agentOnB]);

    // B's container comes up and is reported: it belongs to a known slot, so it is not stopped as a stray.
    t.ctl.hosts.onAgentsStarted(b, [{ job_id: jobId, container_id: 'cb', error: null }]);
    t.ctl.hosts.onStatus(b, {
      resources: resources(now()),
      docker: dockerOk,
      containers: [{ container_id: 'cb', job_id: jobId, image: IMAGE, state: 'running', exit_code: null }],
    });
    expect(link.of('agents.stop')).toHaveLength(0);
    expect(job(jobId).status).toBe('assigned');
  });

  it('a job a host agent rejects starts again once its old container is gone, never two containers for one job', async () => {
    const { t, link, enroll, startRun, starts, job } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: jobId, container_id: 'c1', error: null }]);
    const first = job(jobId).agent_id!;

    // The host has a free slot, but the job's first container still winds down: the job waits in the queue.
    expect(() => t.ctl.runs.onJobRejected(first, jobId, 'app reset failed')).not.toThrow();
    expect(job(jobId).status).toBe('queued');
    expect(starts()).toHaveLength(1);
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(1);

    // The first container exits: the job starts again at once, in a fresh container with a fresh agent.
    t.ctl.hosts.onAgentExited(hostId, jobId, 0, null);
    expect(starts()).toHaveLength(2);
    const second = job(jobId).agent_id!;
    expect(second).not.toBe(first);
    expect(job(jobId).status).toBe('assigned');
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.agent_ids).toEqual([second]);
    expect(link.of('agents.stop')).toHaveLength(0);
  });

  it('a single-use agent whose container is gone is finished: kept in the agents list for history, with when it ended', async () => {
    const { t, enroll, startRun, starts, job } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: jobId, container_id: 'c1', error: null }]);
    const agentId = job(jobId).agent_id!;
    const before = (await t.call('GET', '/api/v1/agents')).body as { id: string; finished_at?: string | null }[];
    expect(before.find((a) => a.id === agentId)?.finished_at).toBeNull();
    t.ctl.hosts.onAgentExited(hostId, jobId, 0, null, 'c1');
    const after = (await t.call('GET', '/api/v1/agents')).body as { id: string; status: string; finished_at?: string | null }[];
    const a = after.find((x) => x.id === agentId);
    expect(a?.status).toBe('offline');
    expect(Date.parse(a?.finished_at ?? '')).not.toBeNaN();
  });

  it('an exit reported for an older container of the job does not touch the slot of its current container', async () => {
    const { t, enroll, startRun, starts, job } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: jobId, container_id: 'c2', error: null }]);
    const agent = job(jobId).agent_id!;

    t.ctl.hosts.onAgentExited(hostId, jobId, 137, 'out of memory', 'c1');
    expect(job(jobId).status).toBe('assigned');
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.agent_ids).toEqual([agent]);

    t.ctl.hosts.onAgentExited(hostId, jobId, 137, 'out of memory', 'c2');
    expect(job(jobId).status).toBe('failed');
  });

  it("an agent container's last output names the cause in the job's outcome, is kept on the job, and goes to control's log", async () => {
    const { t, logs, enroll, startRun, starts, job } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: jobId, container_id: 'c1', error: null }]);

    const output = 'starting job\nwarning: slow vision endpoint\njob failed: claude: invalid x-api-key\n';
    t.ctl.hosts.onAgentExited(hostId, jobId, 1, null, 'c1', output);
    const failed = job(jobId);
    expect(failed.status).toBe('failed');
    expect(failed.outcome_summary).toContain('code 1');
    expect(failed.outcome_summary).toContain('last output: job failed: claude: invalid x-api-key');
    expect(failed.outcome_summary).toContain('output_tail');
    // The job keeps the output: GET /jobs/{id} answers without access to control's log.
    const got = await t.call('GET', `/api/v1/jobs/${jobId}`);
    expect(got.body.output_tail).toBe(output.trimEnd());
    expect(logs.filter((l) => l.msg === 'agent container output')).toEqual([
      {
        level: 'warn',
        msg: 'agent container output',
        extra: expect.objectContaining({ host_id: hostId, job_id: jobId, exit_code: 1, output: output.trimEnd() }),
      },
    ]);
  });

  it("a stored secret in an agent's last output is redacted in the job outcome and in the log", async () => {
    const { t, logs, enroll, startRun, starts, job } = setup();
    t.ctl.secrets.put('prj_taskboard', 'demo-user', 'p4ssw0rd-demo', '', true);
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentExited(hostId, jobId, 1, null, undefined, 'job failed: login refused for p4ssw0rd-demo');
    expect(job(jobId).outcome_summary).toContain('last output: job failed: login refused for');
    expect(job(jobId).outcome_summary).not.toContain('p4ssw0rd-demo');
    expect(JSON.stringify(logs)).not.toContain('p4ssw0rd-demo');
    const got = await t.call('GET', `/api/v1/jobs/${jobId}`);
    expect(got.body.output_tail).toContain('job failed: login refused for');
    expect(got.body.output_tail).not.toContain('p4ssw0rd-demo');
  });

  it('the stored output tail keeps the last 4 KB, cut at a line start, and is left out of job lists', async () => {
    const { t, enroll, startRun, starts } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    const lines = Array.from({ length: 400 }, (_, i) => `line ${i} ${'é'.repeat(20)}`);
    t.ctl.hosts.onAgentExited(hostId, jobId, 1, null, undefined, lines.join('\n'));
    const tail = (await t.call('GET', `/api/v1/jobs/${jobId}`)).body.output_tail as string;
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(OUTPUT_TAIL_MAX);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(OUTPUT_TAIL_MAX - 100);
    expect(tail.endsWith(`line 399 ${'é'.repeat(20)}`)).toBe(true);
    expect(tail.split('\n')[0]).toMatch(/^line \d+ é{20}$/);
    expect(t.ctl.store.job(jobId)).not.toHaveProperty('output_tail');
  });

  it('an exit with no output (or from an older supervisor) reads as before', async () => {
    const { t, logs, enroll, startRun, starts, job } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentExited(hostId, jobId, 137, 'out of memory', undefined, null);
    expect(job(jobId).outcome_summary).toContain('agent container exited with code 137 (out of memory)');
    expect(job(jobId).outcome_summary).not.toContain('last output');
    expect(logs.filter((l) => l.msg === 'agent container output')).toEqual([]);
    expect((await t.call('GET', `/api/v1/jobs/${jobId}`)).body.output_tail).toBeNull();
  });

  it('reconciles: an exited or vanished container fails its job; unknown containers are stopped; a start that never shows up times out', async () => {
    const { t, link, clock, enroll, startRun, starts, job, now } = setup();
    const hostId = await enroll('buildbox', 3);
    await startRun(3);
    const [j1, j2, j3] = starts().map((s) => s.payload.agents[0].job_id as string);
    t.ctl.hosts.onAgentsStarted(hostId, [
      { job_id: j1!, container_id: 'c1', error: null },
      { job_id: j2!, container_id: 'c2', error: null },
    ]);
    const status = (containers: AgentContainer[]) =>
      t.ctl.hosts.onStatus(hostId, { resources: resources(now()), docker: dockerOk, containers });
    status([
      { container_id: 'c1', job_id: j1!, image: IMAGE, state: 'exited', exit_code: 137 },
      { container_id: 'cx', job_id: 'job_01JZZZZZZZZZZZZZZZZZZZZZZZ', image: IMAGE, state: 'running', exit_code: null },
    ]);
    expect(job(j1!).status).toBe('failed');
    expect(job(j1!).outcome_summary).toContain('code 137');
    expect(job(j2!).status).toBe('failed'); // c2 was seen before and is gone now
    expect(link.of('agents.stop').at(-1)!.payload.job_ids).toEqual(['job_01JZZZZZZZZZZZZZZZZZZZZZZZ']);
    expect(job(j3!).status).toBe('assigned');

    clock.advance(START_TIMEOUT_MS + 1);
    status([]);
    expect(job(j3!).status).toBe('queued');
  });

  it('while Docker on a host is unreachable, its jobs and containers are left alone; past the grace they fail with that reason', async () => {
    const { t, link, clock, enroll, startRun, starts, job, now } = setup();
    const hostId = await enroll('buildbox', 2);
    await startRun(2);
    const [j1, j2] = starts().map((s) => s.payload.agents[0].job_id as string);
    t.ctl.hosts.onAgentsStarted(hostId, [
      { job_id: j1!, container_id: 'c1', error: null },
      { job_id: j2!, container_id: 'c2', error: null },
    ]);
    const running = (j: string, c: string): AgentContainer => ({
      container_id: c,
      job_id: j,
      image: IMAGE,
      state: 'running',
      exit_code: null,
    });
    const down: HostDocker = { reachable: false, version: null, image_present: false, error: 'connect ENOENT /var/run/docker.sock' };
    const status = (docker: HostDocker, containers: AgentContainer[]) =>
      t.ctl.hosts.onStatus(hostId, { resources: resources(now()), docker, containers });
    status(dockerOk, [running(j1!, 'c1'), running(j2!, 'c2')]);

    // Docker restarts (live-restore keeps the containers): the empty list means "unknown", not "all gone".
    status(down, []);
    clock.advance(60_000);
    status(down, []);
    expect(job(j1!).status).toBe('assigned');
    expect(job(j2!).status).toBe('assigned');
    expect(link.of('agents.stop')).toHaveLength(0);

    // Back: the containers are there, nothing was lost, nothing is stopped as a stray.
    status(dockerOk, [running(j1!, 'c1'), running(j2!, 'c2')]);
    expect(job(j1!).status).toBe('assigned');
    expect(link.of('agents.stop')).toHaveLength(0);

    // Down for longer than the grace: the jobs fail and say why.
    status(down, []);
    clock.advance(DOCKER_DOWN_GRACE_MS + 1);
    status(down, []);
    expect(job(j1!).status).toBe('failed');
    expect(job(j1!).outcome_summary).toContain('Docker on this host has been unreachable');
    expect(job(j2!).status).toBe('failed');
  });

  it('a running container whose agent never connects fails its job after the start timeout, then gets stopped', async () => {
    const { t, link, clock, enroll, startRun, starts, job, now } = setup();
    const hostId = await enroll('buildbox', 1);
    await startRun(1);
    const j1 = starts()[0]!.payload.agents[0].job_id as string;
    t.ctl.hosts.onAgentsStarted(hostId, [{ job_id: j1, container_id: 'c1', error: null }]);
    const running = () =>
      t.ctl.hosts.onStatus(hostId, {
        resources: resources(now()),
        docker: dockerOk,
        containers: [{ container_id: 'c1', job_id: j1, image: IMAGE, state: 'running', exit_code: null }],
      });
    running();
    expect(job(j1).status).toBe('assigned');
    clock.advance(START_TIMEOUT_MS + 1);
    running();
    expect(job(j1).status).toBe('failed');
    expect(job(j1).outcome_summary).toContain('never connected to control');
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.problem.message).toContain('never connected');
    clock.advance(t.ctl.settings.get().timeouts.stop_grace_ms + 30_000);
    t.ctl.hosts.tick();
    expect(link.of('agents.stop').at(-1)!.payload.job_ids).toEqual([j1]);
  });
});

describe('vision endpoint limits', () => {
  const FALLBACK = { ...VISION, id: 'vep_fallback1', name: 'fallback', base_url: 'http://127.0.0.1:10/v1' };
  const visionOf = (t: ReturnType<typeof setup>['t'], jobId: string) => t.ctl.runs.assignment(t.ctl.store.job(jobId)).vision.insight.id;

  it('never runs more jobs on an endpoint than its Max parallel; the rest wait in the queue', async () => {
    const { t, enroll, startRun, starts, job } = setup();
    t.ctl.settings.update({ vision_endpoints: [{ ...VISION, max_concurrent_agents: 1 }] });
    await enroll('buildbox', 4);
    expect((await startRun(2)).status).toBe(201);
    expect(starts()).toHaveLength(1);
    const placed = starts()[0]!.payload.agents[0].job_id as string;
    const all = t.ctl.db.prepare("SELECT id FROM jobs WHERE project_id = 'prj_taskboard'").all() as { id: string }[];
    const waiting = all.filter((r) => job(r.id).status === 'queued');
    expect(waiting).toHaveLength(1);
    // The Queue page says why it waits (O8).
    expect(t.ctl.runs.waitReason(waiting[0]!.id)?.code).toBe('vision_busy');

    // The first job ends: the endpoint has room again.
    t.ctl.runs.onJobStatus(job(placed).agent_id!, placed, 'completed', 'done');
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(2);
  });

  it('sends new jobs to the fallback while the endpoint is full or failing its health check', async () => {
    const { t, enroll, startRun, starts } = setup();
    t.ctl.settings.update({
      vision_endpoints: [
        { ...VISION, max_concurrent_agents: 1, fallback_endpoint_id: FALLBACK.id },
        { ...FALLBACK, max_concurrent_agents: 1 },
      ],
    });
    await enroll('buildbox', 4);
    expect((await startRun(3)).status).toBe(201);
    // One on the primary, one on the fallback, the third waits for either.
    expect(starts()).toHaveLength(2);
    const ids = starts().map((s) => s.payload.agents[0].job_id as string);
    expect(ids.map((id) => visionOf(t, id)).sort()).toEqual([FALLBACK.id, VISION.id].sort());

    // The primary fails its health check: the next job goes to the fallback even though the primary has room.
    const onPrimary = ids.find((id) => visionOf(t, id) === VISION.id)!;
    t.ctl.runs.visionHealth = (id) => (id === VISION.id ? 'fail' : 'ok');
    t.ctl.runs.onJobStatus(t.ctl.store.job(onPrimary).agent_id!, onPrimary, 'completed', 'done');
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(2);
    const onFallback = ids.find((id) => visionOf(t, id) === FALLBACK.id)!;
    t.ctl.runs.onJobStatus(t.ctl.store.job(onFallback).agent_id!, onFallback, 'completed', 'done');
    t.ctl.runs.tick();
    expect(starts()).toHaveLength(3);
    expect(visionOf(t, starts()[2]!.payload.agents[0].job_id)).toBe(FALLBACK.id);
  });
});

describe('revoke and remove', () => {
  it('revoke closes the supervisor and its agents, fails their jobs, and blocks the credential', async () => {
    const { t, link, enroll, startRun, starts, job, tokenOf } = setup();
    const hostId = await enroll('buildbox', 1);
    await startRun(1);
    const jobId = starts()[0]!.payload.agents[0].job_id;
    const agentId = job(jobId).agent_id!;
    const tokenId = tokenOf(agentId);
    const spy = vi.spyOn(t.ctl.hub, 'disconnectToken');

    const r = await t.call('POST', `/api/v1/hosts/${hostId}/revoke`);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('revoked');
    expect(r.body.agents_running).toBe(0);
    expect(link.disconnected).toEqual([hostId]);
    expect(spy).toHaveBeenCalledWith(tokenId);
    expect(t.ctl.auth.token(tokenId)!.revoked_at).not.toBeNull();
    expect(job(jobId).status).toBe('failed');
    expect(t.ctl.hosts.verifyCredential('rqh_unknown')).toEqual({ status: 'unknown' });

    expect((await t.call('DELETE', `/api/v1/hosts/${hostId}`)).status).toBe(200);
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).status).toBe(404);
  });

  it('doctor and update need a connected host', async () => {
    const { t, link, enroll } = setup();
    const hostId = await enroll('buildbox', 1);
    const doctor = await t.call('POST', `/api/v1/hosts/${hostId}/doctor`);
    expect(doctor.body).toEqual({ queued: true });
    expect(link.of('doctor.run').at(-1)!.payload.image).toBe(IMAGE);
    const upd = await t.call('POST', `/api/v1/hosts/${hostId}/update`, { version: '0.2.0' });
    expect(upd.body).toEqual({ queued: true });
    expect(link.of('host.update').at(-1)!.payload.supervisor_image).toBe('roverqa/host:0.2.0');
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.update.state).toBe('requested');
    // The supervisor reports restarting; the replacement connects with the new version → done.
    const req = link.of('host.update').at(-1)!.payload.request_id;
    t.ctl.hosts.onUpdateResult(hostId, { request_id: req, state: 'restarting', detail: null });
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.update.state).toBe('restarting');
    t.ctl.hosts.onHello(hostId, {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: hostId,
      supervisor_version: '0.2.0',
      platform: 'docker',
      hostname: 'buildbox.local',
      resources: resources(new Date().toISOString()),
      docker: dockerOk,
      containers: [],
    });
    const after = (await t.call('GET', `/api/v1/hosts/${hostId}`)).body;
    expect(after.version).toBe('0.2.0');
    expect(after.update).toMatchObject({ state: 'done', detail: 'now 0.2.0' });
    link.connected.delete(hostId);
    expect((await t.call('POST', `/api/v1/hosts/${hostId}/doctor`)).status).toBe(409);
  });

  it('a self-update to the same version string is done once the new supervisor says hello', async () => {
    const { t, link, enroll } = setup();
    const hostId = await enroll('buildbox', 1);
    const before = (await t.call('GET', `/api/v1/hosts/${hostId}`)).body.version;
    await t.call('POST', `/api/v1/hosts/${hostId}/update`, { version: null });
    const req = link.of('host.update').at(-1)!.payload.request_id;
    t.ctl.hosts.onUpdateResult(hostId, { request_id: req, state: 'restarting', detail: null });
    t.ctl.hosts.onHello(hostId, {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: hostId,
      supervisor_version: before,
      platform: 'docker',
      hostname: 'buildbox.local',
      resources: resources(new Date().toISOString()),
      docker: dockerOk,
      containers: [],
    });
    expect((await t.call('GET', `/api/v1/hosts/${hostId}`)).body.update).toMatchObject({
      state: 'done',
      detail: `restarted, still ${before}`,
    });
  });
});

describe('a supervisor self-update that does not take', () => {
  /** Ask for an update to `version`, the supervisor says restarting; returns a hello sender. */
  async function updating(version: string | null) {
    const s = setup();
    const hostId = await s.enroll('buildbox', 1);
    await s.t.call('POST', `/api/v1/hosts/${hostId}/update`, { version });
    const req = s.link.of('host.update').at(-1)!.payload.request_id;
    s.t.ctl.hosts.onUpdateResult(hostId, { request_id: req, state: 'restarting', detail: null });
    const hello = (supervisor_version: string) =>
      s.t.ctl.hosts.onHello(hostId, {
        protocol_version: HOST_PROTOCOL_VERSION,
        host_id: hostId,
        supervisor_version,
        platform: 'docker',
        hostname: 'buildbox.local',
        resources: resources(s.now()),
        docker: dockerOk,
        containers: [],
      });
    const update = async () => (await s.t.call('GET', `/api/v1/hosts/${hostId}`)).body.update;
    return { ...s, hostId, hello, update };
  }

  it('fails when the supervisor comes back on the old version after a version was asked for', async () => {
    const u = await updating('0.2.0');
    u.hello('0.1.0');
    expect(await u.update()).toMatchObject({ state: 'failed', detail: 'update to 0.2.0 rolled back: still 0.1.0' });
  });

  it('is done when the new supervisor reports the version asked for, with its commit or a v prefix', async () => {
    const u = await updating('v0.2.0');
    u.hello('0.2.0 (abc1234)');
    expect(await u.update()).toMatchObject({ state: 'done', detail: 'now 0.2.0 (abc1234)' });
  });

  it('is done when asked for a tag that is not a version (it cannot tell), as before', async () => {
    const u = await updating('latest');
    u.hello('0.1.0');
    expect(await u.update()).toMatchObject({ state: 'done', detail: 'restarted, still 0.1.0' });
  });

  it('fails when no supervisor says hello within 10 minutes of restarting', async () => {
    const u = await updating('0.2.0');
    u.clock.advance(9 * 60_000);
    u.t.ctl.hosts.tick();
    expect((await u.update()).state).toBe('restarting');
    u.clock.advance(2 * 60_000);
    u.t.ctl.hosts.tick();
    expect(await u.update()).toMatchObject({
      state: 'failed',
      detail: 'no hello from the supervisor within 10 min of the update to 0.2.0',
    });
    // A supervisor that turns up later leaves the failed update as it is.
    u.hello('0.2.0');
    expect(await u.update()).toMatchObject({ state: 'failed' });
  });

  it('counts the 10 minutes from the restart, not from a long image pull before it', async () => {
    const s = setup();
    const hostId = await s.enroll('buildbox', 1);
    await s.t.call('POST', `/api/v1/hosts/${hostId}/update`, { version: '0.2.0' });
    const req = s.link.of('host.update').at(-1)!.payload.request_id;
    s.t.ctl.hosts.onUpdateResult(hostId, { request_id: req, state: 'pulling', detail: null });
    s.clock.advance(30 * 60_000);
    s.t.ctl.hosts.onUpdateResult(hostId, { request_id: req, state: 'restarting', detail: null });
    s.clock.advance(60_000);
    s.t.ctl.hosts.tick();
    expect((await s.t.call('GET', `/api/v1/hosts/${hostId}`)).body.update.state).toBe('restarting');
  });
});

describe('supervisor update target', () => {
  it.each([
    ['ghcr.io/o/roverqa/host:0.1.0', 'ghcr.io/o/roverqa/host:0.2.0'],
    ['ghcr.io/o/roverqa/host@sha256:abc', 'ghcr.io/o/roverqa/host:0.2.0'],
    ['ghcr.io/o/roverqa/host:0.1.0@sha256:abc', 'ghcr.io/o/roverqa/host:0.2.0'],
    ['registry.example.com:5000/host', 'registry.example.com:5000/host:0.2.0'],
  ])('%s → %s', async (supervisorImage, target) => {
    const { t, link, enroll } = setup({ supervisorImage });
    const hostId = await enroll('buildbox', 1);
    await t.call('POST', `/api/v1/hosts/${hostId}/update`, { version: '0.2.0' });
    expect(link.of('host.update').at(-1)!.payload.supervisor_image).toBe(target);
  });
});

describe('slots reserved for verification', () => {
  it('discovery leaves the last free slot of the hosts free; capacity counts only hosts that take jobs', async () => {
    const { t, enroll, startRun, starts } = setup({ reserve: 1 });
    await enroll('buildbox', 2);
    const broken = await enroll('brokenbox', 4, { docker: { ...dockerOk, image_present: false } });
    expect(t.ctl.hosts.capacity()).toEqual({ total: 2, free: 2 });
    await startRun(3);
    expect(starts()).toHaveLength(1);
    expect(starts(broken)).toHaveLength(0);
    expect(t.ctl.hosts.capacity()).toEqual({ total: 2, free: 1 });
  });

  it('a single slot still runs discovery', async () => {
    const { enroll, startRun, starts } = setup({ reserve: 1 });
    await enroll('buildbox', 1);
    await startRun(2);
    expect(starts()).toHaveLength(1);
  });
});

describe('manual pseudo-host', () => {
  it('groups agents started by hand; hidden while there are none', async () => {
    const { t } = setup();
    expect((await t.call('GET', '/api/v1/hosts')).body).toEqual([]);
    t.ctl.db
      .prepare(
        "INSERT INTO agents (id, name, platform, version, status, token_id, created_at) VALUES ('agt_manual1', 'laptop', 'linux-container', '0.1.0', 'online', NULL, ?)",
      )
      .run('2026-11-24T09:00:00.000Z');
    const list = (await t.call('GET', '/api/v1/hosts')).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: MANUAL_HOST_ID, platform: 'manual', status: 'online', max_agents: 1 });
    expect((await t.call('GET', `/api/v1/hosts/${MANUAL_HOST_ID}`)).status).toBe(200);
    expect((await t.call('POST', `/api/v1/hosts/${MANUAL_HOST_ID}/revoke`)).status).toBe(400);
  });

  it('one slot per connected agent; a busy agent shows its job as a slot', async () => {
    const { t } = setup();
    const add = (id: string, status: string) =>
      t.ctl.db
        .prepare(
          "INSERT INTO agents (id, name, platform, version, status, token_id, created_at) VALUES (?, ?, 'linux-container', '0.1.0', ?, NULL, ?)",
        )
        .run(id, id, status, '2026-11-24T09:00:00.000Z');
    add('agt_manual1', 'online');
    add('agt_manual2', 'online');
    add('agt_manual3', 'offline');
    const run = t.ctl.runs.startRun('prj_taskboard', {
      fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const [job] = t.ctl.store.jobsOfRun(run.id);
    t.ctl.store.putJob({ ...job!, agent_id: 'agt_manual1', status: 'running' });
    t.ctl.db.prepare("UPDATE agents SET current_job_id = ?, status = 'busy' WHERE id = 'agt_manual1'").run(job!.id);
    const manual = (await t.call('GET', `/api/v1/hosts/${MANUAL_HOST_ID}`)).body;
    expect(manual).toMatchObject({ max_agents: 2, agents_running: 1 });
    expect(manual.slots).toEqual([
      expect.objectContaining({ job_id: job!.id, agent_id: 'agt_manual1', kind: 'discovery', container_id: null }),
    ]);
  });
});

/** Scripted supervisor over a real socket. */
class FakeSupervisor {
  ws!: WebSocket;
  received: HostControlMessage[] = [];
  closeCode: number | null = null;
  closeReason = '';
  private waiters: { pred: (m: HostControlMessage) => boolean; resolve: (m: HostControlMessage) => void }[] = [];
  private closeWaiters: ((c: number) => void)[] = [];
  constructor(
    private url: string,
    private credential: string,
    private hostId: string,
    private protocolVersion: number = HOST_PROTOCOL_VERSION,
  ) {}
  async connect(): Promise<HostControlMessage> {
    this.ws = new WebSocket(this.url.replace(/^http/, 'ws') + HOST_WS_PATH, { headers: { authorization: `Bearer ${this.credential}` } });
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as HostControlMessage;
      this.received.push(m);
      for (const w of [...this.waiters]) {
        if (!w.pred(m)) continue;
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(m);
      }
    });
    this.ws.on('close', (code, reason) => {
      this.closeCode = code;
      this.closeReason = reason.toString();
      for (const w of this.closeWaiters.splice(0)) w(code);
    });
    this.ws.on('error', () => {});
    await new Promise<void>((res, rej) => {
      this.ws.once('open', () => res());
      this.ws.once('close', (c) => rej(new Error(`closed ${c}`)));
    });
    const reply = this.waitFor((m) => m.type === 'host.welcome' || m.type === 'host.reject', true);
    const t = new Date().toISOString();
    this.send('host.hello', {
      protocol_version: this.protocolVersion,
      host_id: this.hostId,
      supervisor_version: '0.1.0',
      platform: 'docker',
      hostname: 'buildbox.local',
      resources: resources(t),
      docker: dockerOk,
      containers: [],
    });
    return reply;
  }
  send(type: HostMessage['type'], payload: unknown) {
    this.ws.send(JSON.stringify({ v: HOST_PROTOCOL_VERSION, id: `s${Math.random()}`, ts: new Date().toISOString(), type, payload }));
  }
  waitFor(pred: (m: HostControlMessage) => boolean, past = false): Promise<HostControlMessage> {
    const hit = past ? this.received.find(pred) : undefined;
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => this.waiters.push({ pred, resolve }));
  }
  waitClose(): Promise<number> {
    return this.closeCode !== null ? Promise.resolve(this.closeCode) : new Promise((r) => this.closeWaiters.push(r));
  }
}

describe('host WebSocket (real server)', () => {
  it('an agent control rejects (old protocol) fails its job with that reason, not as a network problem', async () => {
    const clock = new ManualClock();
    const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const srv = await serverControl({ helloTimeoutMs: 500, clock, log: (level, msg, extra) => logs.push({ level, msg, extra }) });
    cleanup = srv.cleanup;
    const ctl = srv.control;
    appPerAgent(ctl);
    const link = new RecordingLink();
    ctl.hosts.link = link;
    const created = ctl.hosts.create({ name: 'buildbox', platform: 'docker', max_agents: 1, agent_image: IMAGE });
    const hostId = created.host.id;
    ctl.hosts.join({ join_token: created.join_token.secret, hostname: 'buildbox.local', platform: 'docker', supervisor_version: '0.1.0' });
    link.connected.add(hostId);
    const now = () => clock.now().toISOString();
    ctl.hosts.onHello(hostId, {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: hostId,
      supervisor_version: '0.1.0',
      platform: 'docker',
      hostname: 'buildbox.local',
      resources: resources(now()),
      docker: dockerOk,
      containers: [],
    });
    ctl.hosts.onDoctorResult(hostId, link.of('doctor.run').at(-1)?.payload.request_id ?? 'x', {
      ran_at: now(),
      status: 'ok',
      checks: [{ check: 'docker', status: 'ok', detail: 'reachable', fix: null }],
    });
    ctl.runs.startRun('prj_taskboard', {
      fleet: [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const launch = link.of('agents.start').at(-1)!.payload.agents[0];
    ctl.hosts.onAgentsStarted(hostId, [{ job_id: launch.job_id, container_id: 'c1', error: null }]);

    // The container's agent is from an older image: control refuses its protocol.
    const agent = new FakeAgent({ url: srv.url, token: launch.agent_token, name: launch.agent_name, protocolVersion: 999 });
    await agent.connect().catch(() => {});
    expect(await agent.waitClose()).toBe(CloseCode.versionUnsupported);
    expect(logs.filter((l) => l.msg === 'agent rejected')).toEqual([
      expect.objectContaining({ level: 'warn', extra: expect.objectContaining({ code: 'version_unsupported' }) }),
    ]);

    clock.advance(START_TIMEOUT_MS + 1);
    ctl.hosts.onStatus(hostId, {
      resources: resources(now()),
      docker: dockerOk,
      containers: [{ container_id: 'c1', job_id: launch.job_id, image: IMAGE, state: 'running', exit_code: null }],
    });
    const job = ctl.store.job(launch.job_id);
    expect(job.status).toBe('failed');
    expect(job.outcome_summary).toContain('control rejected the agent: protocol 999 is not supported');
    expect(job.outcome_summary).toContain('agent image');
    expect(job.outcome_summary).not.toContain('ROVERQA_AGENT_CONTROL_URL');
  });

  it('join → hello/welcome → doctor → agents.start → agent gets its job → revoke closes both sockets', async () => {
    const srv = await serverControl({ helloTimeoutMs: 500 });
    cleanup = srv.cleanup;
    const api = async (method: string, path: string, body?: unknown, auth = true) => {
      const res = await fetch(srv.url + path, {
        method,
        headers: { ...(auth ? { authorization: `Bearer ${srv.apiToken}` } : {}), 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // biome-ignore lint/suspicious/noExplicitAny: test reads loosely; contract tests validate shapes.
      return { status: res.status, body: (await res.json()) as any };
    };
    const created = await api('POST', '/api/v1/hosts', { name: 'buildbox', platform: 'docker', max_agents: 1, agent_image: IMAGE });
    const joined = await api(
      'POST',
      HOST_JOIN_PATH,
      { join_token: created.body.join_token.secret, hostname: 'buildbox.local', platform: 'docker', supervisor_version: '0.1.0' },
      false,
    );
    expect(joined.status).toBe(200);
    const hostId = joined.body.host_id;

    // A wrong credential is rejected with 4001.
    const bad = new FakeSupervisor(srv.url, 'rqh_nope', hostId);
    await expect(bad.connect().then(() => bad.waitClose())).resolves.toBe(CloseCode.badToken);

    const sup = new FakeSupervisor(srv.url, joined.body.credential, hostId);
    const welcome = await sup.connect();
    expect(welcome.type).toBe('host.welcome');
    if (welcome.type !== 'host.welcome') throw new Error('unreachable');
    expect(welcome.payload.config).toMatchObject({ max_agents: 1, agent_image: IMAGE, draining: false });
    expect(welcome.payload.keep_job_ids).toEqual([]);

    const doctor = await sup.waitFor((m) => m.type === 'doctor.run', true);
    const startWait = sup.waitFor((m) => m.type === 'agents.start');
    sup.send('doctor.result', {
      request_id: (doctor.payload as { request_id: string }).request_id,
      report: { ran_at: new Date().toISOString(), status: 'ok', checks: [] },
    });
    const run = await api('POST', '/api/v1/projects/prj_taskboard/runs', {
      fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    expect(run.status).toBe(201);
    const start = (await startWait) as Extract<HostControlMessage, { type: 'agents.start' }>;
    const launch = start.payload.agents[0]!;
    sup.send('agents.started', {
      request_id: start.payload.request_id,
      results: [{ job_id: launch.job_id, container_id: 'c1', error: null }],
    });

    // The "container": an agent with the per-job token, no agent id of its own.
    const agent = new FakeAgent({ url: srv.url, token: launch.agent_token, name: launch.agent_name });
    expect((await agent.connect()).type).toBe('welcome');
    const assign = await agent.waitFor((m) => m.type === 'job.assign', { includePast: true });
    expect((assign.payload as { job: { id: string } }).job.id).toBe(launch.job_id);
    expect(agent.agentId).toBe((assign.payload as { job: { agent_id: string } }).job.agent_id);

    const hostView = (await api('GET', `/api/v1/hosts/${hostId}`)).body;
    expect(hostView).toMatchObject({ status: 'online', agents_running: 1, agent_ids: [agent.agentId] });

    const supClosed = sup.waitClose();
    const agentClosed = agent.waitClose();
    expect((await api('POST', `/api/v1/hosts/${hostId}/revoke`)).status).toBe(200);
    expect(await supClosed).toBe(CloseCode.revoked);
    expect(await agentClosed).toBe(CloseCode.revoked);

    const again = new FakeSupervisor(srv.url, joined.body.credential, hostId);
    await expect(again.connect().then(() => again.waitClose())).resolves.toBe(CloseCode.revoked);
  });
});

describe('host socket connection rules (real server)', () => {
  /** A joined host whose supervisor is connected and passed its doctor check. */
  async function connectedHost(opts: { clock?: ManualClock; helloTimeoutMs?: number } = {}) {
    const logs: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
    const srv = await serverControl({ helloTimeoutMs: 500, log: (level, msg, extra) => logs.push({ level, msg, extra }), ...opts });
    cleanup = srv.cleanup;
    const ctl = srv.control;
    const created = ctl.hosts.create({ name: 'buildbox', platform: 'docker', max_agents: 1, agent_image: IMAGE });
    const hostId = created.host.id;
    const { credential } = ctl.hosts.join({
      join_token: created.join_token.secret,
      hostname: 'buildbox.local',
      platform: 'docker',
      supervisor_version: '0.1.0',
    });
    const sup = new FakeSupervisor(srv.url, credential, hostId);
    expect((await sup.connect()).type).toBe('host.welcome');
    const doctor = await sup.waitFor((m) => m.type === 'doctor.run', true);
    sup.send('doctor.result', {
      request_id: (doctor.payload as { request_id: string }).request_id,
      report: { ran_at: new Date().toISOString(), status: 'ok', checks: [] },
    });
    await until(() => ctl.hosts.get(hostId).doctor?.status === 'ok');
    return { srv, ctl, hostId, credential, sup, logs };
  }

  async function until(pred: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(pred()).toBe(true);
  }

  it('a closed supervisor socket marks the host offline, and its job is requeued once the host is lost', async () => {
    const clock = new ManualClock();
    const { ctl, hostId, sup, logs } = await connectedHost({ clock });
    expect(logs).toContainEqual(
      expect.objectContaining({
        level: 'info',
        msg: 'host connected',
        extra: { host_id: hostId, hostname: 'buildbox.local', version: '0.1.0' },
      }),
    );
    const startWait = sup.waitFor((m) => m.type === 'agents.start');
    ctl.runs.startRun('prj_taskboard', {
      fleet: [{ persona_id: 'per_explorer', count: 1, mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    });
    const start = (await startWait) as Extract<HostControlMessage, { type: 'agents.start' }>;
    const launch = start.payload.agents[0]!;
    sup.send('agents.started', {
      request_id: start.payload.request_id,
      results: [{ job_id: launch.job_id, container_id: 'c1', error: null }],
    });
    await until(() => ctl.hosts.get(hostId).agents_running === 1);

    sup.ws.close();
    await until(() => !ctl.hosts.link!.isConnected(hostId));
    expect(ctl.hosts.get(hostId).status).toBe('offline');
    expect(logs).toContainEqual(expect.objectContaining({ msg: 'host disconnected', extra: { host_id: hostId } }));

    clock.advance(HOST_LOST_MS + 1);
    ctl.hosts.tick();
    expect(ctl.store.job(launch.job_id).status).toBe('queued');
  });

  it('a second connection replaces the first, and the old socket closing late leaves the host online', async () => {
    const { srv, ctl, hostId, credential, sup } = await connectedHost();
    const second = new FakeSupervisor(srv.url, credential, hostId);
    expect((await second.connect()).type).toBe('host.welcome');
    expect(await sup.waitClose()).toBe(CloseCode.replacedByNewConnection);
    expect(sup.closeReason).toBe('replaced by a new connection');
    // Give the old socket's close event time to reach control.
    await new Promise((r) => setTimeout(r, 50));
    expect(ctl.hosts.link!.isConnected(hostId)).toBe(true);
    expect(ctl.hosts.get(hostId).status).toBe('online');
    expect(second.closeCode).toBeNull();
  });

  it('a hello with an unsupported protocol version is refused with its own close code', async () => {
    const { srv, ctl, hostId, credential, sup } = await connectedHost();
    const old = new FakeSupervisor(srv.url, credential, hostId, 999);
    const reply = await old.connect();
    expect(reply.type).toBe('host.reject');
    expect(reply.payload).toEqual({
      code: 'version_unsupported',
      message: 'host protocol 999 is not supported',
      supported_versions: [...SUPPORTED_HOST_PROTOCOL_VERSIONS],
    });
    expect(await old.waitClose()).toBe(CloseCode.versionUnsupported);
    // The refused socket does not replace the working one.
    expect(sup.closeCode).toBeNull();
    expect(ctl.hosts.link!.isConnected(hostId)).toBe(true);
  });
  it('a hello for another host is refused as a bad credential', async () => {
    const { srv, credential, sup } = await connectedHost();
    const other = new FakeSupervisor(srv.url, credential, 'hst_someoneelse');
    const reply = await other.connect();
    expect(reply.payload).toMatchObject({ code: 'bad_token', message: 'the credential belongs to another host than hst_someoneelse' });
    expect(await other.waitClose()).toBe(CloseCode.badToken);
    expect(sup.closeCode).toBeNull();
  });

  it('an unknown credential is refused with its reason', async () => {
    const { srv, hostId, sup } = await connectedHost();
    const stranger = new FakeSupervisor(srv.url, 'not-a-credential', hostId);
    const reply = await stranger.connect();
    expect(reply.payload).toMatchObject({ code: 'bad_token', message: 'missing or invalid host credential' });
    expect(await stranger.waitClose()).toBe(CloseCode.badToken);
    expect(sup.closeCode).toBeNull();
  });

  it('disconnecting one host closes only its socket, with the revoked code and reason', async () => {
    const { srv, ctl, hostId, sup } = await connectedHost();
    const created = ctl.hosts.create({ name: 'otherbox', platform: 'docker', max_agents: 1, agent_image: IMAGE });
    const { credential } = ctl.hosts.join({
      join_token: created.join_token.secret,
      hostname: 'otherbox.local',
      platform: 'docker',
      supervisor_version: '0.1.0',
    });
    const other = new FakeSupervisor(srv.url, credential, created.host.id);
    expect((await other.connect()).type).toBe('host.welcome');
    const rejected = sup.waitFor((m) => m.type === 'host.reject');
    ctl.hostHub.disconnect(hostId);
    expect((await rejected).payload).toMatchObject({ code: 'revoked', message: 'the host was revoked' });
    expect(await sup.waitClose()).toBe(CloseCode.revoked);
    expect(ctl.hostHub.isConnected(hostId)).toBe(false);
    expect(ctl.hostHub.isConnected(created.host.id)).toBe(true);
    expect(other.closeCode).toBeNull();
  });

  it('a lower-case bearer with extra spaces is still a credential', async () => {
    const { srv, hostId, credential } = await connectedHost();
    const ws = new WebSocket(srv.url.replace(/^http/, 'ws') + HOST_WS_PATH, { headers: { authorization: `bearer   ${credential}` } });
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    ws.on('error', () => {});
    await new Promise((r) => ws.once('open', r));
    // Accepted: the hub waits for the hello (and then times out) instead of refusing the credential.
    expect(await closed).toBe(CloseCode.helloTimeout);
    expect(hostId).toBeTruthy();
  });

  it('a supervisor that sends no hello in time is closed', async () => {
    const { srv, credential } = await connectedHost({ helloTimeoutMs: 100 });
    const ws = new WebSocket(srv.url.replace(/^http/, 'ws') + HOST_WS_PATH, { headers: { authorization: `Bearer ${credential}` } });
    const frames: HostControlMessage[] = [];
    ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
    ws.on('error', () => {});
    const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
    expect(code).toBe(CloseCode.helloTimeout);
    expect(frames.map((f) => f.type)).toEqual(['host.reject']);
    expect(frames[0]!.payload).toMatchObject({ code: 'protocol_error', message: 'no hello in time' });
  });

  it.each([
    ['a frame that is not JSON', (sup: FakeSupervisor) => sup.ws.send('not json')],
    ['a frame that breaks the schema', (sup: FakeSupervisor) => sup.send('host.status', { resources: 'lots' })],
    ['a second hello', (sup: FakeSupervisor) => sup.send('host.hello', {})],
  ])('%s closes the socket as a protocol error, logged with the host', async (_what, send) => {
    const { hostId, sup, logs } = await connectedHost();
    send(sup);
    expect(await sup.waitClose()).toBe(CloseCode.protocolError);
    const errs = logs.filter((l) => l.msg === 'host protocol error');
    expect(errs).toEqual([expect.objectContaining({ level: 'warn', extra: { host_id: hostId, message: expect.any(String) } })]);
  });

  it('a schema error names the field it is about', async () => {
    const { sup, logs } = await connectedHost();
    sup.send('host.status', { resources: 'lots' });
    await sup.waitClose();
    expect(logs.find((l) => l.msg === 'host protocol error')?.extra?.message).toMatch(/^invalid frame: \S*\S /);
  });

  it('a frame before the hello is a protocol error', async () => {
    const { srv, credential } = await connectedHost();
    const ws = new WebSocket(srv.url.replace(/^http/, 'ws') + HOST_WS_PATH, { headers: { authorization: `Bearer ${credential}` } });
    ws.on('error', () => {});
    await new Promise((r) => ws.once('open', r));
    const closed = new Promise<number>((r) => ws.on('close', (c) => r(c)));
    const t = new Date().toISOString();
    ws.send(
      JSON.stringify({
        v: HOST_PROTOCOL_VERSION,
        id: 's1',
        ts: t,
        type: 'host.status',
        payload: { resources: resources(t), docker: dockerOk, containers: [] },
      }),
    );
    expect(await closed).toBe(CloseCode.protocolError);
  });

  it("status and log frames reach the host's record and control's log", async () => {
    const { ctl, hostId, sup, logs } = await connectedHost();
    const t = new Date().toISOString();
    sup.send('host.status', { resources: { ...resources(t), cpu_count: 64 }, docker: dockerOk, containers: [] });
    sup.send('log', { level: 'warn', message: 'disk almost full' });
    await until(() => logs.some((l) => l.msg === 'host: disk almost full'));
    expect(logs).toContainEqual({ level: 'warn', msg: 'host: disk almost full', extra: { host_id: hostId } });
    expect(ctl.hosts.get(hostId).resources?.cpu_count).toBe(64);
  });

  it('a supervisor that misses its heartbeats is closed and the host goes offline', async () => {
    const clock = new ManualClock();
    const { ctl, hostId, sup, logs } = await connectedHost({ clock });
    clock.advance(MISSED_HEARTBEATS_OFFLINE * ctl.settings.get().timeouts.heartbeat_ms - 1);
    ctl.hostHub.checkHeartbeats();
    expect(ctl.hostHub.isConnected(hostId)).toBe(true);
    clock.advance(2);
    ctl.hostHub.checkHeartbeats();
    expect(ctl.hostHub.isConnected(hostId)).toBe(false);
    expect(await sup.waitClose()).toBe(1001);
    expect(sup.closeReason).toBe('missed heartbeats');
    expect(logs).toContainEqual(expect.objectContaining({ msg: 'host disconnected', extra: { host_id: hostId } }));
  });

  it('control shutting down closes the supervisor normally, without marking the host disconnected', async () => {
    const { ctl, hostId, sup, logs } = await connectedHost();
    ctl.hostHub.closeAll();
    expect(await sup.waitClose()).toBe(CloseCode.normal);
    expect(sup.closeReason).toBe('control shutting down');
    await new Promise((r) => setTimeout(r, 30));
    expect(logs.filter((l) => l.msg === 'host disconnected')).toEqual([]);
    expect(hostId).toBeTruthy();
  });
});
