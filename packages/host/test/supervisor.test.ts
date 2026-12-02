// The supervisor against a mocked Docker Engine API and a fake control socket. No network, no real Docker, no sleeps:
// every step awaits the supervisor's own frame queue (`idle()`).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloseCode, type HostResources, imageRepository, HOST_CONTAINER_LABELS as L, splitImage } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialIo } from '../src/credential-store.js';
import { Docker, demuxLogs } from '../src/docker.js';
import { parseDoctorJson, parseDoctorTable } from '../src/doctor.js';
import { FatalError, Supervisor } from '../src/supervisor.js';
import type { RefillMethod } from '../src/warm.js';
import { FakeDocker, FakeSocket, muxed } from './fakes.js';

const HOST = 'hst_01JHOSTAAAAAAAAAAAAAAAAAAA';
const JOB_A = 'job_01JJOBAAAAAAAAAAAAAAAAAAAA';
const JOB_B = 'job_01JJOBBBBBBBBBBBBBBBBBBBBB';
const IMAGE = 'registry.example.com/sample-app-rover:1.0.0';
const NOW = new Date('2026-11-24T10:00:00.000Z');
const resources: HostResources = {
  cpu_count: 4,
  cpu_load_pct: 5,
  mem_total_mb: 8000,
  mem_used_mb: 2000,
  disk_total_mb: 100_000,
  disk_free_mb: 50_000,
  measured_at: NOW.toISOString(),
};
const config = { host_name: 'buildbox', max_agents: 2, draining: false, agent_image: IMAGE, heartbeat_interval_ms: 15_000 };

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function setup(
  opts: {
    joinStatus?: number;
    selfContainerId?: string | null;
    agentNetwork?: string;
    joinTokenFile?: string;
    startDeadlineMs?: number;
    stopSlackMs?: number;
    dockerProbeMs?: number;
    credentialIo?: CredentialIo;
    dockerSocket?: string;
    warmApps?: number;
    refill?: RefillMethod;
    /** Overrides of the welcome's host config. */
    config?: Partial<typeof config>;
    /** Called with each new socket (e.g. to close it at once, like an unreachable control). */
    onSocket?: (s: FakeSocket) => void;
  } = {},
) {
  const sleeps: number[] = [];
  /** Replaces the supervisor's timers: records each wait and returns at once. Set `onSleep` to act on a wait. */
  const timing = { onSleep: (_ms: number, _sup: Supervisor) => {} };
  const clock = { ms: 1_000_000 };
  const stateDir = mkdtempSync(join(tmpdir(), 'roverqa-host-'));
  dirs.push(stateDir);
  const docker = new FakeDocker();
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const joins: unknown[] = [];
  const fakeFetch = (async (_url: string, init: { body: string }) => {
    joins.push(JSON.parse(init.body));
    const status = opts.joinStatus ?? 200;
    const body =
      status === 200
        ? { host_id: HOST, host_name: 'buildbox', credential: 'rqh_secretcredential' }
        : { error: { code: 'unauthorized', message: 'unknown or already used join token' } };
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  const make = (joinToken: string | null = 'rqj_jointoken') => {
    current = new Supervisor({
      controlUrl: 'http://control.example:8640',
      joinToken,
      joinTokenFile: opts.joinTokenFile ?? null,
      stateDir,
      docker: new Docker(docker.transport),
      version: '0.1.0',
      agentNetwork: opts.agentNetwork ?? 'roverqa',
      selfContainerId: opts.selfContainerId ?? null,
      fetch: fakeFetch,
      openSocket: (url, headers) => {
        const s = new FakeSocket(url, headers);
        sockets.push(s);
        if (opts.onSocket) queueMicrotask(() => opts.onSocket?.(s));
        return s;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        timing.onSleep(ms, current);
      },
      resources: () => resources,
      ...(opts.startDeadlineMs ? { startDeadlineMs: opts.startDeadlineMs } : {}),
      ...(opts.stopSlackMs ? { stopSlackMs: opts.stopSlackMs } : {}),
      ...(opts.dockerProbeMs ? { dockerProbeMs: opts.dockerProbeMs } : {}),
      ...(opts.credentialIo ? { credentialIo: opts.credentialIo } : {}),
      ...(opts.dockerSocket ? { dockerSocket: opts.dockerSocket } : {}),
      ...(opts.warmApps !== undefined ? { warmApps: opts.warmApps } : {}),
      ...(opts.refill ? { refill: opts.refill } : {}),
      now: () => NOW,
      clock: () => clock.ms,
      log: (level, msg, extra) => logs.push(`${level} ${msg} ${JSON.stringify(extra ?? {})}`),
    });
    return current;
  };
  let current: Supervisor;
  const sup = make();
  current = sup;

  /** connect() + open + welcome; returns the socket and the pending connect promise. */
  const connect = async (s: Supervisor = sup, keep: string[] = []) => {
    const done = s.connect();
    await until(() => sockets.length > 0 && !sockets.at(-1)!.closed);
    const ws = sockets.at(-1)!;
    ws.open();
    await s.idle();
    ws.deliver('host.welcome', {
      protocol_version: 1,
      host_id: HOST,
      config: { ...config, ...opts.config },
      keep_job_ids: keep,
      server_time: NOW.toISOString(),
    });
    await s.idle();
    return { ws, done };
  };
  return { stateDir, docker, sockets, logs, joins, sup, make, connect, clock, sleeps, timing };
}

/** Wait for a condition that becomes true after pending promises settle (no timers). */
async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setImmediate(r));
  if (!pred()) throw new Error('condition never became true');
}

/** Like until, on real timers (the warm pool's readiness checks run on them). */
async function eventually(pred: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !pred() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  if (!pred()) throw new Error('condition never became true');
}

/** A heartbeat control answers: each pong confirms every frame sent before its ping, so confirmed exits are removed. */
async function answered(sup: Supervisor, ws: FakeSocket): Promise<void> {
  sup.heartbeat();
  await sup.idle();
  ws.answerPings();
  await sup.idle();
}

const agentLabels = (job: string) => ({ [L.kind]: 'agent', [L.host]: HOST, [L.job]: job });

describe('enrollment', () => {
  it('exchanges the join token once and keeps the credential (0600) for later starts', async () => {
    const { sup, make, joins, stateDir } = setup();
    const c = await sup.credential();
    expect(c.host_id).toBe(HOST);
    expect(joins).toEqual([{ join_token: 'rqj_jointoken', hostname: 'buildbox', platform: 'docker', supervisor_version: '0.1.0' }]);
    const file = join(stateDir, 'credential.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8')).credential).toBe('rqh_secretcredential');

    const again = make(null); // restart without a join token
    expect((await again.credential()).credential).toBe('rqh_secretcredential');
    expect(joins).toHaveLength(1);
  });

  it('an unreadable stored credential is set aside and the host joins again with its join token', async () => {
    const { make, joins, stateDir, logs } = setup();
    writeFileSync(join(stateDir, 'credential.json'), '{"host_id":"hst_01JHOSTAAAA'); // a write cut short
    const c = await make('rqj_jointoken').credential();
    expect(c.host_id).toBe(HOST);
    expect(joins).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(stateDir, 'credential.json'), 'utf8')).credential).toBe('rqh_secretcredential');
    expect(logs.join('\n')).toContain('unreadable');
  });

  it('an unreadable stored credential without a join token is a clear fatal error', async () => {
    const { make, stateDir } = setup();
    writeFileSync(join(stateDir, 'credential.json'), 'not json');
    await expect(make(null).credential()).rejects.toThrow(FatalError);
    await expect(make(null).credential()).rejects.toThrow(/join token/);
  });

  it('a used or expired join token is fatal (no retry loop)', async () => {
    const { sup } = setup({ joinStatus: 401 });
    await expect(sup.credential()).rejects.toThrow(FatalError);
    await expect(sup.credential()).rejects.toThrow(/already used/);
  });

  it('a credential that cannot be saved after a join (disk full) is kept in memory and saved once there is room', async () => {
    const fault = { enospc: true };
    const credentialIo: CredentialIo = {
      writeAll(fd, data) {
        if (fault.enospc) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        writeSync(fd, data);
      },
    };
    const { sup, make, joins, stateDir, logs, connect } = setup({ credentialIo });
    await expect(sup.credential()).resolves.toMatchObject({ host_id: HOST });
    expect(existsSync(join(stateDir, 'credential.json'))).toBe(false);
    expect(logs.join('\n')).toMatch(/could not save the host credential.*ENOSPC/);
    const { ws } = await connect(); // the join token is spent: the host works on the credential it holds
    expect(ws.headers.authorization).toBe('Bearer rqh_secretcredential');
    fault.enospc = false;
    sup.heartbeat();
    await sup.idle();
    expect(JSON.parse(readFileSync(join(stateDir, 'credential.json'), 'utf8')).credential).toBe('rqh_secretcredential');
    await make(null).credential(); // a restart finds it
    expect(joins).toHaveLength(1);
  });

  it("a join that fails on control's side (5xx) is not fatal: the run loop retries it", async () => {
    for (const joinStatus of [500, 502, 503]) {
      const { sup, joins } = setup({ joinStatus });
      const err = await sup.credential().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(FatalError);
      // Nothing was stored: the next try joins again with the same token.
      await sup.credential().catch(() => {});
      expect(joins).toHaveLength(2);
    }
  });

  it('a join that never reaches control (network error) is not fatal either', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'roverqa-host-'));
    dirs.push(stateDir);
    const sup = new Supervisor({
      controlUrl: 'http://control.example:8640',
      joinToken: 'rqj_jointoken',
      joinTokenFile: null,
      stateDir,
      docker: new Docker(new FakeDocker().transport),
      version: '0.1.0',
      agentNetwork: 'roverqa',
      selfContainerId: null,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
      log: () => {},
    });
    const err = await sup.credential().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(FatalError);
  });

  it('dials out with the credential and says hello with resources, docker state and containers', async () => {
    const { sup, sockets, docker } = setup();
    docker.images.add(IMAGE);
    docker.add({ Labels: agentLabels(JOB_A), State: 'running', Image: IMAGE });
    const done = sup.connect();
    await until(() => sockets.length === 1);
    const ws = sockets[0]!;
    expect(ws.url).toBe('ws://control.example:8640/api/v1/host/ws');
    expect(ws.headers.authorization).toBe('Bearer rqh_secretcredential');
    ws.open();
    await sup.idle();
    const hello = ws.of('host.hello')[0]!.payload;
    expect(hello).toMatchObject({ host_id: HOST, platform: 'docker', hostname: 'buildbox', supervisor_version: '0.1.0', resources });
    expect(hello.docker).toEqual({ reachable: true, version: '27.3.1', image_present: null, error: null });
    expect(hello.containers).toEqual([expect.objectContaining({ job_id: JOB_A, state: 'running' })]);
    ws.serverClose(1000);
    await expect(done).resolves.toBe(1000);
  });

  it('a frame that breaks the protocol is not sent: an error is logged and the socket stays open', async () => {
    const { sup, sockets, logs } = setup();
    // A measuring bug: a load share over 100 %. Control would close the socket on this hello.
    const bad = { ...resources, cpu_load_pct: 150 };
    (sup as unknown as { o: { resources: () => HostResources } }).o.resources = () => bad;
    const done = sup.connect();
    await until(() => sockets.length === 1);
    const ws = sockets[0]!;
    ws.open();
    await sup.idle();
    expect(ws.of('host.hello')).toEqual([]);
    expect(ws.closed).toBeNull();
    expect(logs.some((l) => l.startsWith('error host.hello frame not sent'))).toBe(true);
    ws.serverClose(1000);
    await expect(done).resolves.toBe(1000);
  });

  it('revoked (4005) and bad credential (4001) stop the supervisor', async () => {
    const { sup, sockets } = setup();
    const done = sup.connect();
    await until(() => sockets.length === 1);
    sockets[0]!.serverClose(CloseCode.revoked);
    await expect(done).rejects.toThrow(/revoked/);
    const again = sup.connect();
    await until(() => sockets.length === 2);
    sockets[1]!.serverClose(CloseCode.badToken);
    await expect(again).rejects.toThrow(FatalError);
  });

  it('a supervisor version control does not support (4002) stops it instead of reconnecting forever', async () => {
    const { sup, sockets } = setup();
    const done = sup.connect();
    await until(() => sockets.length === 1);
    sockets[0]!.serverClose(CloseCode.versionUnsupported);
    await expect(done).rejects.toThrow(FatalError);
    await expect(done).rejects.toThrow(/supervisor version/);
  });

  it('a normal or going-away close is not fatal: the run loop reconnects', async () => {
    const { sup, sockets } = setup();
    for (const [i, code] of [1000, 1001, 1006].entries()) {
      const done = sup.connect();
      await until(() => sockets.length === i + 1);
      sockets[i]!.serverClose(code);
      await expect(done).resolves.toBe(code);
    }
  });
});

describe('stop', () => {
  it('stop() closes the control socket normally and ends run()', async () => {
    const { sup, sockets } = setup();
    const running = sup.run({ status: false });
    await until(() => sockets.length === 1);
    const ws = sockets[0]!;
    ws.open();
    await sup.idle();
    sup.stop();
    await expect(running).resolves.toBeUndefined();
    expect(ws.closed).toBe(1000);
    expect(sockets).toHaveLength(1); // no reconnect
  });
});

describe('run loop', () => {
  it('reconnects with a doubling backoff capped at 30 s', async () => {
    const { sup, sleeps, timing } = setup({ onSocket: (s) => s.serverClose(1006) });
    timing.onSleep = () => {
      if (sleeps.length === 7) sup.stop();
    };
    await sup.run({ status: false });
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  it('starts the backoff again at 1 s after a connection that lasted over a minute', async () => {
    let n = 0;
    const { sup, sleeps, timing, clock } = setup({
      onSocket: (s) => {
        if (++n === 3) clock.ms += 61_000;
        s.serverClose(1006);
      },
    });
    timing.onSleep = () => {
      if (sleeps.length === 4) sup.stop();
    };
    await sup.run({ status: false });
    expect(sleeps).toEqual([1000, 2000, 1000, 2000]);
  });

  it('serve() waits 60 s after a fatal error, then returns 1', async () => {
    const { make, sleeps, logs } = setup();
    const sup = make(null); // no credential, no join token
    await expect(sup.serve()).resolves.toBe(1);
    expect(sleeps).toEqual([60_000]);
    expect(logs.join('\n')).toContain('no host credential stored');
  });

  it('serve() returns 0 when stopped during the fatal wait', async () => {
    const { make, timing } = setup();
    timing.onSleep = (_ms, s) => s.stop();
    await expect(make(null).serve()).resolves.toBe(0);
  });
});

describe('compose enrollment', () => {
  it('reads the join token from ROVERQA_JOIN_TOKEN_FILE when no token is set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-token-'));
    dirs.push(dir);
    const file = join(dir, 'join-token');
    writeFileSync(file, 'rqj_fromfile\n');
    const { make, joins } = setup({ joinTokenFile: file });
    expect((await make(null).credential()).host_id).toBe(HOST);
    expect(joins).toEqual([expect.objectContaining({ join_token: 'rqj_fromfile' })]);
  });

  it('a credential control no longer knows is dropped and the host joins again when a join token is at hand', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-token-'));
    dirs.push(dir);
    const file = join(dir, 'join-token');
    writeFileSync(file, 'rqj_first');
    const { make, joins, sockets, stateDir } = setup({ joinTokenFile: file });
    await make(null).credential(); // enrolled earlier; then control's data was reset and bootstrap enrolled again
    writeFileSync(file, 'rqj_second');
    const sup = make(null);
    const first = sup.connect();
    await until(() => sockets.length === 1);
    sockets[0]!.serverClose(CloseCode.badToken);
    await expect(first).resolves.toBe(CloseCode.badToken); // not fatal: the run loop reconnects
    expect(existsSync(join(stateDir, 'credential.json'))).toBe(false);
    const second = sup.connect();
    await until(() => sockets.length === 2);
    expect(joins.map((j) => (j as { join_token: string }).join_token)).toEqual(['rqj_first', 'rqj_second']);
    // Rejected again right after a fresh join: a real error, stop.
    sockets[1]!.serverClose(CloseCode.badToken);
    await expect(second).rejects.toThrow(FatalError);
  });

  it('ROVERQA_AGENT_NETWORK=self puts agent containers on the supervisor container network', async () => {
    const { docker, connect, sup } = setup({ agentNetwork: 'self', selfContainerId: 'supself' });
    docker.add({ Id: 'supself', Name: 'rq-host-1', Labels: {}, Networks: ['rq-stack_default'] });
    docker.images.add(IMAGE);
    const { ws } = await connect();
    ws.deliver('agents.start', {
      request_id: 'r1',
      image: IMAGE,
      agents: [{ job_id: JOB_A, agent_name: 'a-1', agent_token: 'rqa_t', control_url: 'http://control:8640', env: {} }],
    });
    await sup.idle();
    expect(docker.byJob(JOB_A)!.HostConfig).toMatchObject({ NetworkMode: 'rq-stack_default' });
  });

  it('ROVERQA_AGENT_NETWORK=self outside a container fails the start with a readable error', async () => {
    const { docker, connect, sup } = setup({ agentNetwork: 'self', selfContainerId: null });
    docker.images.add(IMAGE);
    const { ws } = await connect();
    ws.deliver('agents.start', {
      request_id: 'r1',
      image: IMAGE,
      agents: [{ job_id: JOB_A, agent_name: 'a-1', agent_token: 'rqa_t', control_url: 'http://control:8640', env: {} }],
    });
    await sup.idle();
    expect(ws.of('agents.started')[0]!.payload.results[0]!.error).toMatch(/does not run in a container/);
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });
});

describe('agent containers', () => {
  it('welcome removes orphans (jobs control no longer expects, leftover doctor containers) and keeps the rest', async () => {
    const { docker, connect } = setup();
    const keep = docker.add({ Labels: agentLabels(JOB_A) });
    docker.add({ Labels: agentLabels(JOB_B) });
    docker.add({ Labels: { [L.kind]: 'agent', [L.host]: HOST } }); // no job label
    docker.add({ Labels: { [L.kind]: 'doctor', [L.host]: HOST } });
    docker.add({ Labels: { [L.kind]: 'app-probe', [L.host]: HOST } });
    const other = docker.add({ Labels: { [L.kind]: 'agent', [L.host]: 'hst_someoneelse', [L.job]: JOB_B } });
    const unrelated = docker.add({ Labels: {} });
    const { ws } = await connect(undefined, [JOB_A]);
    expect([...docker.containers.keys()].sort()).toEqual([keep.Id, other.Id, unrelated.Id].sort());
    expect(ws.of('host.status')).toHaveLength(1);
    expect(ws.of('host.status')[0]!.payload.containers.map((c) => c.job_id)).toEqual([JOB_A]);
  });

  it('host.status carries the warm pool: its size per project, ready and booting, and no rates before a job', async () => {
    const { connect } = setup({ warmApps: 2 });
    const { ws } = await connect();
    expect(ws.of('host.status')[0]?.payload.warm).toEqual({ size: 2, ready: 0, booting: 0, warm_hit_rate: null, claim_p95_ms: null });
  });

  it('agents.start pulls a missing image and starts one fresh container per job with the agent token and control URL', async () => {
    const { docker, connect, logs, sup } = setup();
    const { ws } = await connect();
    ws.deliver('agents.start', {
      request_id: 'r1',
      image: IMAGE,
      agents: [
        {
          job_id: JOB_A,
          agent_name: 'buildbox-1',
          agent_token: 'rqa_tokenA',
          // control's advertised public URL; the container gets the URL this supervisor reaches control on instead
          control_url: 'http://localhost:8640',
          env: { EXTRA: '1' },
        },
        { job_id: JOB_B, agent_name: 'buildbox-2', agent_token: 'rqa_tokenB', control_url: 'http://control.example:8640', env: {} },
      ],
    });
    await sup.idle();
    expect(docker.calls).toContain('POST /images/create');
    const a = docker.byJob(JOB_A)!;
    expect(a.State).toBe('running');
    expect(a.Name).toBe(`/roverqa-agent-${JOB_A}`);
    expect(a.Image).toBe(IMAGE);
    expect(a.Cmd).toEqual(['run', '--once']);
    expect(a.Env).toEqual([
      'EXTRA=1',
      'ROVERQA_CONTROL_URL=http://control.example:8640',
      'ROVERQA_AGENT_TOKEN=rqa_tokenA',
      'ROVERQA_AGENT_NAME=buildbox-1',
    ]);
    expect(a.Env.some((e) => e.startsWith('CLAUDE_CODE_OAUTH_TOKEN'))).toBe(false);
    expect(a.Labels).toEqual(agentLabels(JOB_A));
    expect(a.HostConfig).toMatchObject({ NetworkMode: 'roverqa', ShmSize: 1024 * 1048576, Init: true });
    const started = ws.of('agents.started')[0]!.payload;
    expect(started.request_id).toBe('r1');
    expect(started.results).toEqual([
      { job_id: JOB_A, container_id: a.Id, error: null },
      { job_id: JOB_B, container_id: docker.byJob(JOB_B)!.Id, error: null },
    ]);
    // Agent tokens never reach the logs.
    expect(logs.join('\n')).not.toContain('rqa_token');
  });

  it('reports a pull or start failure per job instead of crashing', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect();
    docker.pullError = 'pull access denied for registry.example.com/sample-app-rover';
    const launch = { job_id: JOB_A, agent_name: 'a', agent_token: 'rqa_x', control_url: 'http://control.example:8640', env: {} };
    ws.deliver('agents.start', { request_id: 'r1', image: IMAGE, agents: [launch] });
    await sup.idle();
    expect(ws.of('agents.started')[0]!.payload.results[0]!.error).toContain('pull access denied');

    docker.pullError = null;
    docker.startError = 'OCI runtime create failed';
    ws.deliver('agents.start', { request_id: 'r2', image: IMAGE, agents: [launch] });
    await sup.idle();
    expect(ws.of('agents.started')[1]!.payload.results[0]).toEqual({
      job_id: JOB_A,
      container_id: null,
      error: expect.stringContaining('OCI runtime'),
    });
    expect(docker.byJob(JOB_A)).toBeUndefined(); // the failed container was removed
  });

  it('keeps sending heartbeats while a long image pull or container stop is in progress', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect();
    const statuses = () => ws.of('host.status').length;
    let release!: () => void;
    docker.slow = new Promise<void>((r) => {
      release = r;
    });
    const launch = { job_id: JOB_A, agent_name: 'a', agent_token: 'rqa_x', control_url: 'http://control.example:8640', env: {} };
    ws.deliver('agents.start', { request_id: 'r1', image: IMAGE, agents: [launch] });
    await until(() => docker.calls.includes('POST /images/create'));

    // The pull takes minutes; control drops a host after 3 missed heartbeats, so they must not wait behind it.
    const before = statuses();
    sup.heartbeat();
    await until(() => statuses() > before);
    expect(ws.of('agents.started')).toHaveLength(0);

    docker.slow = null;
    release();
    await sup.idle();
    expect(ws.of('agents.started')[0]!.payload.results[0]!.error).toBeNull();

    // A container that ignores SIGTERM holds `docker stop` for the whole grace period.
    let release2!: () => void;
    docker.slow = new Promise<void>((r) => {
      release2 = r;
    });
    ws.deliver('agents.stop', { job_ids: [JOB_A], grace_ms: 60_000 });
    await until(() => docker.calls.some((c) => c.endsWith('/stop')));
    const mid = statuses();
    sup.heartbeat();
    await until(() => statuses() > mid);
    docker.slow = null;
    release2();
    await sup.idle();
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });

  it('an exited job container is reported (agent.exited) and removed once control answered', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    const { ws } = await connect(undefined, [JOB_A, JOB_B]);
    docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 137, OOMKilled: true });
    docker.add({ Labels: agentLabels(JOB_B), State: 'running' });
    await sup.sendStatus();
    expect(ws.of('agent.exited')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ job_id: JOB_A, exit_code: 137, detail: 'out of memory' }) }),
    ]);
    expect(docker.byJob(JOB_A)).toBeDefined(); // handed to the socket is not received
    await answered(sup, ws);
    expect(docker.byJob(JOB_A)).toBeUndefined();
    const status = ws.of('host.status').at(-1)!.payload;
    expect(status.containers.map((c) => c.job_id)).toEqual([JOB_B]);
    expect(status.docker.image_present).toBe(true);
  });

  it("an exited job container's last output goes to control with the exit, before the container is removed", async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A]);
    const early = Array.from({ length: 100 }, (_, i) => `step ${i}`).join('\n');
    docker.add({
      Labels: agentLabels(JOB_A),
      State: 'exited',
      ExitCode: 1,
      Output: `${early}\nwarning: no vision endpoint answered\njob failed: claude: invalid x-api-key\n`,
    });
    await sup.sendStatus();
    const { output } = ws.of('agent.exited')[0]!.payload;
    expect(output).toContain('job failed: claude: invalid x-api-key');
    expect(output).toContain('warning: no vision endpoint answered');
    expect(output).not.toContain('step 0\n'); // only the end of what it printed
    expect(output!.length).toBeLessThanOrEqual(4000);
    expect(docker.logQueries).toEqual([expect.stringMatching(/(^|&)tail=\d+/)]); // Docker sends only the end
    await answered(sup, ws);
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });

  it('an exit whose output Docker cannot read is still reported, without output', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A]);
    const c = docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 1, Output: 'job failed: x' });
    docker.logsFail.add(c.Id);
    await sup.sendStatus();
    expect(ws.of('agent.exited')[0]!.payload).toMatchObject({ job_id: JOB_A, exit_code: 1, output: null });
    await answered(sup, ws);
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });

  it('a job container that exits is reported right away, without waiting for the heartbeat', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    const { ws } = await connect();
    const launch = (job_id: string) => ({ job_id, agent_name: job_id, agent_token: 'rqa_x', control_url: 'http://c', env: {} });
    ws.deliver('agents.start', { request_id: 'r1', image: IMAGE, agents: [launch(JOB_A), launch(JOB_B)] });
    await sup.idle();
    await until(() => docker.waiting() === 2);
    docker.exit(JOB_A, 0);
    await until(() => ws.of('agent.exited').length === 1);
    await sup.idle();
    expect(ws.of('agent.exited')[0]!.payload).toMatchObject({ job_id: JOB_A, exit_code: 0 });
    await answered(sup, ws); // the ping sent with the exit itself went out before it
    expect(docker.byJob(JOB_A)).toBeUndefined();
    expect(
      ws
        .of('host.status')
        .at(-1)!
        .payload.containers.map((c) => c.job_id),
    ).toEqual([JOB_B]);
  });

  it('after a reconnect, containers of jobs control still expects are watched too', async () => {
    const { docker, connect, sup } = setup();
    docker.add({ Labels: agentLabels(JOB_A) });
    const { ws } = await connect(undefined, [JOB_A]);
    await until(() => docker.waiting() === 1);
    docker.exit(JOB_A, 1);
    await until(() => ws.of('agent.exited').length === 1);
    await sup.idle();
    expect(ws.of('agent.exited')[0]!.payload).toMatchObject({ job_id: JOB_A, exit_code: 1 });
    await answered(sup, ws);
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });

  it('agents.stop stops and removes the containers of those jobs only', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A, JOB_B]);
    docker.add({ Labels: agentLabels(JOB_A) });
    docker.add({ Labels: agentLabels(JOB_B) });
    ws.deliver('agents.stop', { job_ids: [JOB_A], grace_ms: 10_000 });
    await sup.idle();
    expect(docker.calls.filter((c) => c.endsWith('/stop'))).toHaveLength(1);
    expect(docker.byJob(JOB_A)).toBeUndefined();
    expect(docker.byJob(JOB_B)).toBeDefined();
  });

  it('agents.stop still stops the other containers when one stop fails, and reports status after', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A, JOB_B]);
    docker.add({ Labels: agentLabels(JOB_A) });
    docker.add({ Labels: agentLabels(JOB_B) });
    docker.stopFails.add(JOB_A);
    const before = ws.of('host.status').length;
    ws.deliver('agents.stop', { job_ids: [JOB_A, JOB_B], grace_ms: 10_000 });
    await sup.idle();
    expect(docker.byJob(JOB_B)).toBeUndefined();
    expect(ws.of('host.status').length).toBeGreaterThan(before);
  });
});

describe('exit reporting', () => {
  it('keeps sending host.status when an exited container cannot be removed, and reports its exit once', async () => {
    const { docker, connect, sup, logs } = setup();
    const { ws } = await connect(undefined, [JOB_A, JOB_B]);
    const stuck = docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 1 });
    docker.add({ Labels: agentLabels(JOB_B), State: 'running' });
    docker.removeFails.add(stuck.Id);
    const before = ws.of('host.status').length;
    for (let i = 0; i < 3; i++) await answered(sup, ws);
    expect(ws.of('host.status').length).toBeGreaterThanOrEqual(before + 3);
    expect(
      ws
        .of('host.status')
        .at(-1)!
        .payload.containers.map((c) => c.job_id),
    ).toEqual([JOB_B]);
    expect(ws.of('agent.exited').map((m) => m.payload.container_id)).toEqual([stuck.Id]);
    expect(logs.filter((l) => l.includes('could not remove')).length).toBe(1);

    // Once Docker lets go of it, the next heartbeat removes it.
    docker.removeFails.clear();
    await answered(sup, ws);
    expect(docker.containers.has(stuck.Id)).toBe(false);
    expect(ws.of('agent.exited')).toHaveLength(1);
  });

  it("warnings go to control as log frames too, so they show in control's log", async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A]);
    const stuck = docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 1 });
    docker.removeFails.add(stuck.Id);
    await answered(sup, ws);
    await answered(sup, ws);
    expect(ws.of('log').map((m) => m.payload)).toEqual([{ level: 'warn', message: expect.stringContaining('could not remove') }]);
  });

  it('a socket that closes mid-status loses no exit: the container stays and the exit is reported after reconnect', async () => {
    const { docker, connect, sup } = setup();
    const first = await connect(undefined, [JOB_A]);
    const oom = docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 137, OOMKilled: true });
    docker.onInspect = (id) => {
      if (id === oom.Id) first.ws.serverClose(1006);
    };
    sup.heartbeat();
    await sup.idle();
    await first.done;
    docker.onInspect = null;
    expect(first.ws.of('agent.exited')).toHaveLength(0);
    expect(docker.containers.has(oom.Id)).toBe(true); // not removed: nobody was told

    const second = await connect(undefined, []);
    await sup.idle();
    expect(second.ws.of('host.hello')[0]!.payload.containers).toEqual([
      expect.objectContaining({ container_id: oom.Id, state: 'exited', exit_code: 137 }),
    ]);
    expect(second.ws.of('agent.exited').map((m) => m.payload)).toEqual([
      { job_id: JOB_A, container_id: oom.Id, exit_code: 137, detail: 'out of memory', output: null },
    ]);
    expect(docker.containers.has(oom.Id)).toBe(false);
  });

  it('an exit a closing socket dropped is sent again after the reconnect; the container stays until control answered', async () => {
    const { docker, connect, sup } = setup();
    const first = await connect(undefined, [JOB_A]);
    const oom = docker.add({
      Labels: agentLabels(JOB_A),
      State: 'exited',
      ExitCode: 137,
      OOMKilled: true,
      Output: 'FATAL: out of memory in the browser\n',
    });
    first.ws.closing = true; // control's close frame came in: what is sent now is dropped without an error
    sup.heartbeat();
    await sup.idle();
    expect(first.ws.dropped.map((m) => m.type)).toContain('agent.exited');
    expect(docker.containers.has(oom.Id)).toBe(true); // control never answered: nothing is removed
    first.ws.serverClose(1006);
    await first.done;

    const second = await connect(undefined, [JOB_A]);
    expect(second.ws.of('host.hello')[0]!.payload.containers).toEqual([
      expect.objectContaining({ container_id: oom.Id, state: 'exited', exit_code: 137 }),
    ]);
    expect(second.ws.of('agent.exited').map((m) => m.payload)).toEqual([
      { job_id: JOB_A, container_id: oom.Id, exit_code: 137, detail: 'out of memory', output: 'FATAL: out of memory in the browser' },
    ]);
    expect(docker.containers.has(oom.Id)).toBe(true);
    await answered(sup, second.ws);
    expect(docker.containers.has(oom.Id)).toBe(false);
    expect(second.ws.of('agent.exited')).toHaveLength(1);
  });

  it('only a pong to a ping sent after the exit lets the container go', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A]);
    const c = docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 0 });
    sup.heartbeat(); // a ping, then the status that sends the exit
    await sup.idle();
    ws.pong(); // the answer to a ping sent before the exit: it says nothing about the exit
    await sup.idle();
    expect(ws.of('agent.exited')).toHaveLength(1);
    expect(docker.containers.has(c.Id)).toBe(true);
    await answered(sup, ws);
    expect(docker.containers.has(c.Id)).toBe(false);
    expect(ws.of('agent.exited')).toHaveLength(1);
  });

  it('a container whose job label is not a job id is listed without a job; the status still goes out and nothing is removed', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_B]);
    const odd = docker.add({ Labels: agentLabels('not-a-job'), State: 'exited', ExitCode: 1 });
    docker.add({ Labels: agentLabels(JOB_B), State: 'running' });
    const before = ws.of('host.status').length;
    await answered(sup, ws);
    expect(ws.of('host.status').length).toBeGreaterThan(before);
    expect(
      ws
        .of('host.status')
        .at(-1)!
        .payload.containers.map((c) => [c.container_id, c.job_id]),
    ).toContainEqual([odd.Id, null]);
    expect(ws.of('agent.exited')).toEqual([]);
    expect(docker.containers.has(odd.Id)).toBe(true);
  });

  it('overlapping heartbeats and status requests report an exit once', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A]);
    docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 0 });
    sup.heartbeat();
    sup.heartbeat();
    const queued = sup.sendStatus();
    sup.heartbeat();
    await queued;
    await sup.idle();
    expect(ws.of('agent.exited')).toHaveLength(1);
  });

  it('one container that cannot be inspected does not drop the status of the others', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A, JOB_B]);
    const bad = docker.add({ Labels: agentLabels(JOB_A), State: 'exited' });
    docker.add({ Labels: agentLabels(JOB_B), State: 'running' });
    docker.inspectFails.add(bad.Id);
    const before = ws.of('host.status').length;
    sup.heartbeat();
    await sup.idle();
    expect(ws.of('host.status').length).toBe(before + 1);
    expect(
      ws
        .of('host.status')
        .at(-1)!
        .payload.containers.map((c) => c.job_id),
    ).toEqual([JOB_B]);
    expect(ws.of('agent.exited').map((m) => m.payload)).toEqual([
      { job_id: JOB_A, container_id: bad.Id, exit_code: null, detail: expect.stringContaining('inspect failed'), output: null },
    ]);
  });

  it('welcome still cleans up the other orphans when one cannot be removed', async () => {
    const { docker, connect } = setup();
    const stuck = docker.add({ Labels: agentLabels(JOB_A) });
    docker.add({ Labels: agentLabels(JOB_B) });
    docker.removeFails.add(stuck.Id);
    const { ws } = await connect(undefined, []);
    expect(docker.byJob(JOB_B)).toBeUndefined();
    expect(ws.of('host.status')).toHaveLength(1);
  });
});

describe('frame ordering', () => {
  const launch = (job_id: string) => ({ job_id, agent_name: job_id, agent_token: 'rqa_x', control_url: 'http://c', env: {} });
  const OTHER = 'registry.example.com/other-app-rover:2.0.0';

  it('a slow image pull for one job does not hold the start of another job', async () => {
    const { docker, connect } = setup();
    docker.images.add(IMAGE);
    let release!: () => void;
    docker.slowImages.set(OTHER, new Promise<void>((r) => (release = r)));
    const { ws } = await connect();
    ws.deliver('agents.start', { request_id: 'r1', image: OTHER, agents: [launch(JOB_A)] });
    await until(() => docker.calls.includes('POST /images/create'));
    ws.deliver('agents.start', { request_id: 'r2', image: IMAGE, agents: [launch(JOB_B)] });
    await until(() => ws.of('agents.started').length === 1);
    expect(ws.of('agents.started')[0]!.payload).toMatchObject({ request_id: 'r2', results: [{ job_id: JOB_B, error: null }] });
    release();
    await until(() => ws.of('agents.started').length === 2);
  });

  it('a pull that outlives the start deadline fails the start and never creates the container', async () => {
    const { docker, connect, sup } = setup({ startDeadlineMs: 20 });
    let release!: () => void;
    docker.slowImages.set(OTHER, new Promise<void>((r) => (release = r)));
    const { ws } = await connect();
    ws.deliver('agents.start', { request_id: 'r1', image: OTHER, agents: [launch(JOB_A)] });
    await sup.idle();
    expect(ws.of('agents.started')[0]!.payload.results[0]).toEqual({
      job_id: JOB_A,
      container_id: null,
      error: expect.stringContaining('still being pulled'),
    });
    release();
    await until(() => docker.images.has(OTHER)); // the pull goes on: the next start finds the image
    await sup.idle();
    expect(docker.calls).not.toContain('POST /containers/create');
  });

  it('repeated agents.stop for a job that is already stopping make one docker stop', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect(undefined, [JOB_A]);
    docker.add({ Labels: agentLabels(JOB_A) });
    let release!: () => void;
    docker.slow = new Promise<void>((r) => (release = r));
    for (let i = 0; i < 10; i++) ws.deliver('agents.stop', { job_ids: [JOB_A], grace_ms: 10_000 });
    await until(() => docker.calls.some((c) => c.endsWith('/stop')));
    docker.slow = null;
    release();
    await sup.idle();
    expect(docker.calls.filter((c) => c.endsWith('/stop'))).toHaveLength(1);
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });

  it('a stop grace past the timer limit does not kill the container at once (CodeQL js/resource-exhaustion)', async () => {
    // setTimeout fires a delay over 2^31 - 1 ms after 1 ms: the "grace" would end before docker stop even started.
    const { docker, connect, logs } = setup({ stopSlackMs: 10 });
    const { ws } = await connect(undefined, [JOB_A]);
    docker.add({ Labels: agentLabels(JOB_A) });
    docker.stopHangs.add(JOB_A);
    ws.deliver('agents.stop', { job_ids: [JOB_A], grace_ms: 2 ** 31 });
    await until(() => docker.calls.some((c) => c.endsWith('/stop')));
    await new Promise((r) => setTimeout(r, 100));
    expect(docker.calls.filter((c) => c.endsWith('/kill'))).toEqual([]);
    expect(logs.join('\n')).not.toContain('did not stop');
  });

  it('a heartbeat interval under a second from control is read as one second', async () => {
    // Control drops a host after 3 missed heartbeats, and so does the host: 3 × 1 ms would drop a healthy socket.
    const { connect, sup, clock } = setup();
    const { ws } = await connect();
    ws.deliver('host.config', { config: { ...config, heartbeat_interval_ms: 1 } });
    await sup.idle();
    clock.ms += 100;
    sup.heartbeat();
    expect(ws.terminated).toBe(false);
  });

  it('a docker stop that hangs holds no other job, and the container is killed after grace plus slack', async () => {
    const { docker, connect, sup } = setup({ stopSlackMs: 10 });
    docker.images.add(IMAGE);
    const { ws } = await connect(undefined, [JOB_A]);
    docker.add({ Labels: agentLabels(JOB_A) });
    docker.stopHangs.add(JOB_A);
    ws.deliver('agents.stop', { job_ids: [JOB_A], grace_ms: 10 });
    await until(() => docker.calls.some((c) => c.endsWith('/stop')));
    ws.deliver('agents.start', { request_id: 'r1', image: IMAGE, agents: [launch(JOB_B)] });
    await until(() => ws.of('agents.started').length === 1);
    expect(docker.byJob(JOB_B)!.State).toBe('running');
    await sup.idle();
    expect(docker.calls.filter((c) => c.endsWith('/kill'))).toHaveLength(1);
    expect(docker.byJob(JOB_A)).toBeUndefined();
  });
});

describe('host work outlives the socket', () => {
  const SLOW = 'registry.example.com/slow-app-rover:3.0.0';
  /** run() with a doctor.run whose image pull never ends (a registry that keeps sending progress). */
  const hungDoctor = async (o: { serve?: boolean } = {}) => {
    const t = setup();
    t.docker.slowImages.set(IMAGE, new Promise<void>(() => {}));
    const running = o.serve ? t.sup.serve() : t.sup.run({ status: false });
    await until(() => t.sockets.length === 1);
    const ws = t.sockets[0]!;
    ws.open();
    ws.deliver('host.welcome', { protocol_version: 1, host_id: HOST, config, keep_job_ids: [], server_time: NOW.toISOString() });
    ws.deliver('doctor.run', { request_id: 'd1', image: IMAGE });
    await until(() => t.docker.calls.some((c) => c.startsWith('POST /images/create')));
    return { ...t, ws, running };
  };

  it('a close during a doctor pull reconnects at once; the pull goes on', async () => {
    const { sockets, ws, sup } = await hungDoctor();
    ws.serverClose(1006);
    await until(() => sockets.length === 2);
    sup.stop();
  });

  it('stop() during a doctor pull ends serve() with 0', async () => {
    const { sup, running } = await hungDoctor({ serve: true });
    sup.stop();
    await expect(running).resolves.toBe(0);
  });

  it('host.config during a doctor pull applies at once', async () => {
    const { sup, ws } = await hungDoctor();
    ws.deliver('host.config', { config: { ...config, max_agents: 7 } });
    await until(() => sup.config?.max_agents === 7);
    sup.stop();
  });

  it('a doctor or update pull past the deadline is reported as still being pulled; the pull goes on', async () => {
    const { docker, connect, sup } = setup({ startDeadlineMs: 20 });
    let release!: () => void;
    docker.slowImages.set(SLOW, new Promise<void>((r) => (release = r)));
    const { ws } = await connect();
    ws.deliver('doctor.run', { request_id: 'd1', image: SLOW });
    ws.deliver('host.update', { request_id: 'u1', agent_image: SLOW, supervisor_image: null });
    await sup.idle(); // host work is tracked: idle() waits for both to give up on the pull
    expect(ws.of('doctor.result')[0]!.payload.report.checks.find((c) => c.check === 'agent image')).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('still being pulled'),
    });
    expect(ws.of('update.result')[1]!.payload).toMatchObject({ state: 'failed', detail: expect.stringContaining('still being pulled') });
    expect(docker.calls.filter((c) => c.startsWith('POST /images/create'))).toHaveLength(1); // one pull, shared
    release();
    await until(() => docker.images.has(SLOW));
    await sup.idle();
  });
});

describe('control socket liveness', () => {
  it('pings control with every heartbeat and drops a connection that stays silent for 3 intervals', async () => {
    const { connect, sup, clock } = setup();
    const { ws, done } = await connect();
    sup.heartbeat();
    await sup.idle();
    expect(ws.pings).toBe(1);
    // Control answers: the connection stays up however long it lasts.
    for (let i = 0; i < 5; i++) {
      clock.ms += config.heartbeat_interval_ms;
      ws.pong();
      sup.heartbeat();
      await sup.idle();
    }
    expect(ws.closed).toBeNull();
    // Half-open: nothing comes back any more.
    clock.ms += 3 * config.heartbeat_interval_ms + 1;
    sup.heartbeat();
    await expect(done).resolves.toBe(1006);
    expect(ws.terminated).toBe(true);
  });

  it('any frame from control counts as a sign of life', async () => {
    const { connect, sup, clock } = setup();
    const { ws } = await connect();
    clock.ms += 2 * config.heartbeat_interval_ms;
    ws.deliver('host.config', { config });
    clock.ms += 2 * config.heartbeat_interval_ms;
    sup.heartbeat();
    await sup.idle();
    expect(ws.closed).toBeNull();
  });
});

const DOCTOR_TABLE = [
  '       Check       Detail                      Fix',
  '       ----------  --------------------------  ---',
  'OK     node        v22.12.0                    ',
  'FAIL   claude cli  claude not found on PATH    Install the claude CLI in the image.',
  'WARN   memory      1.5 GB free                 Give the container 2 GB or more.',
  'SKIP   vision      no endpoint configured      ',
].join('\n');

describe('docker state in status and hello', () => {
  it('Docker down: host.status says unreachable with the error and lists no containers', async () => {
    const { docker, connect, sup } = setup();
    docker.add({ Labels: agentLabels(JOB_A), State: 'running', Image: IMAGE });
    const { ws } = await connect();
    docker.down = true;
    sup.heartbeat();
    await sup.idle();
    const status = ws.of('host.status').at(-1)!.payload;
    expect(status.docker).toMatchObject({ reachable: false, version: null, error: expect.stringMatching(/ENOENT/) });
    expect(status.containers).toEqual([]);
  });

  it('a container list that fails marks Docker unreachable, not reachable with no containers', async () => {
    const { docker, connect, sup } = setup();
    docker.add({ Labels: agentLabels(JOB_A), State: 'running', Image: IMAGE });
    const { ws } = await connect();
    docker.fails.add('list');
    sup.heartbeat();
    await sup.idle();
    const status = ws.of('host.status').at(-1)!.payload;
    expect(status.docker).toMatchObject({ reachable: false, error: expect.stringMatching(/list failed/) });
    expect(status.containers).toEqual([]);
  });

  it.each(['version', 'list', 'inspect'] as const)(
    'a Docker daemon that stops answering (%s) is reported as unreachable, and the next hello still goes out',
    async (route) => {
      const { docker, connect, sup, sockets } = setup({ dockerProbeMs: 20 });
      docker.add({ Labels: agentLabels(JOB_A), State: 'exited', ExitCode: 0, Image: IMAGE });
      const { ws, done } = await connect(sup, [JOB_A]);
      docker.hangs.add(route);
      sup.heartbeat();
      await sup.idle();
      expect(ws.of('host.status').at(-1)!.payload.docker).toMatchObject({
        reachable: false,
        error: expect.stringMatching(/did not answer within/),
      });
      ws.serverClose(1001);
      await done;
      void sup.connect();
      await until(() => sockets.length === 2);
      sockets[1]!.open();
      await sup.idle();
      const hello = sockets[1]!.of('host.hello');
      expect(hello).toHaveLength(1);
      expect(hello[0]!.payload.docker).toMatchObject({ reachable: false, error: expect.stringMatching(/did not answer within/) });
    },
  );

  it('a hello goes out when only GET /info hangs', async () => {
    const { docker, sup, sockets } = setup({ dockerProbeMs: 20 });
    await sup.credential();
    docker.hangs.add('info');
    void sup.connect();
    await until(() => sockets.length === 1);
    sockets[0]!.open();
    await sup.idle();
    const hello = sockets[0]!.of('host.hello');
    expect(hello).toHaveLength(1);
    expect(hello[0]!.payload).toMatchObject({ hostname: 'unknown', docker: { reachable: true } });
  });
});

describe('doctor', () => {
  it('parses the agent doctor table', () => {
    expect(parseDoctorTable(DOCTOR_TABLE)).toEqual([
      { check: 'node', status: 'ok', detail: 'v22.12.0', fix: null },
      { check: 'claude cli', status: 'fail', detail: 'claude not found on PATH', fix: 'Install the claude CLI in the image.' },
      { check: 'memory', status: 'warn', detail: '1.5 GB free', fix: 'Give the container 2 GB or more.' },
      { check: 'vision', status: 'ok', detail: 'skipped: no endpoint configured', fix: null },
    ]);
    expect(parseDoctorTable('sh: roverqa-agent: not found')).toEqual([]);
  });

  it('runs host checks plus the agent doctor in a throwaway container, then removes it', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    docker.doctorOutput = DOCTOR_TABLE;
    docker.doctorExit = 1;
    const add = vi.spyOn(docker, 'add');
    const { ws } = await connect();
    ws.deliver('doctor.run', { request_id: 'd1', image: IMAGE });
    await sup.idle();
    const report = ws.of('doctor.result')[0]!.payload;
    expect(report.request_id).toBe('d1');
    expect(report.report.status).toBe('fail');
    expect(report.report.checks.map((c) => `${c.status} ${c.check}`)).toEqual([
      'ok docker',
      'ok disk',
      'ok agent image',
      'ok agent: node',
      'fail agent: claude cli',
      'warn agent: memory',
      'ok agent: vision',
    ]);
    expect([...docker.containers.values()].filter((c) => c.Labels[L.kind] === 'doctor')).toHaveLength(0);
    // Vision endpoint and Claude token come per job: the doctor container is told so.
    expect(add.mock.calls.map(([c]) => c.Env).find((e) => e?.includes('ROVERQA_AGENT_TOKEN=doctor-only'))).toContain(
      'ROVERQA_DOCTOR_PER_JOB=1',
    );
  });

  it('reads the agent doctor JSON line whole: long details, skips, lines around it', () => {
    const long = `vision endpoint answered 503 ${'x'.repeat(200)}`;
    const out = [
      'some warning on stderr',
      JSON.stringify({
        roverqa_doctor: 1,
        checks: [
          { check: 'Vision endpoint', status: 'fail', detail: long, fix: 'Check the endpoint.' },
          { check: 'Claude token', status: 'skip', detail: 'control hands it out with each job', fix: null },
        ],
      }),
      '',
    ].join('\n');
    expect(parseDoctorJson(out)).toEqual([
      { check: 'Vision endpoint', status: 'fail', detail: long, fix: 'Check the endpoint.' },
      { check: 'Claude token', status: 'ok', detail: 'skipped: control hands it out with each job', fix: null },
    ]);
    expect(parseDoctorJson(DOCTOR_TABLE)).toBeNull(); // an older agent image: the table parser takes over
  });

  it('asks the agent for JSON and runs the doctor container like a job container (Init, /dev/shm)', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    const long = 'y'.repeat(150);
    docker.doctorOutput = JSON.stringify({ roverqa_doctor: 1, checks: [{ check: 'Browser', status: 'ok', detail: long, fix: null }] });
    const add = vi.spyOn(docker, 'add');
    const { ws } = await connect();
    ws.deliver('doctor.run', { request_id: 'd1', image: IMAGE });
    await sup.idle();
    expect(ws.of('doctor.result')[0]!.payload.report.checks.at(-1)).toEqual({
      check: 'agent: Browser',
      status: 'ok',
      detail: long,
      fix: null,
    });
    const spec = add.mock.calls.map(([c]) => c).find((c) => c.Labels?.[L.kind] === 'doctor')!;
    expect(spec.Env).toContain('ROVERQA_DOCTOR_JSON=1');
    expect(spec.HostConfig).toMatchObject({ Init: true, ShmSize: 1024 * 1048576, NetworkMode: 'roverqa' });
  });

  it('docker unreachable and a missing image come back as failing checks with fixes', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect();
    docker.pullError = 'manifest unknown';
    ws.deliver('doctor.run', { request_id: 'd1', image: IMAGE });
    await sup.idle();
    const img = ws.of('doctor.result')[0]!.payload.report.checks.find((c) => c.check === 'agent image')!;
    expect(img.status).toBe('fail');
    expect(img.fix).toContain('registry');

    docker.down = true;
    ws.deliver('doctor.run', { request_id: 'd2', image: IMAGE });
    await sup.idle();
    const d = ws.of('doctor.result')[1]!.payload.report;
    expect(d.checks).toEqual([expect.objectContaining({ check: 'docker', status: 'fail', fix: expect.stringContaining('docker.sock') })]);
  });
});

describe('update', () => {
  it('re-pulls the agent image', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect();
    ws.deliver('host.update', { request_id: 'u1', agent_image: IMAGE, supervisor_image: null });
    await sup.idle();
    expect(ws.of('update.result').map((m) => m.payload.state)).toEqual(['pulling', 'done']);
    expect(docker.images.has(IMAGE)).toBe(true);
  });

  it('replaces its own container from the new image (same settings) and the next one cleans up the old one', async () => {
    const SELF = 'self'.padEnd(64, 'f');
    const { docker, connect, sup, make } = setup({ selfContainerId: SELF });
    const self = docker.add({
      Id: SELF,
      Name: 'roverqa-host',
      Image: 'roverqa/host:0.1.0',
      Env: ['ROVERQA_CONTROL_URL=http://control.example:8640'],
      Labels: {},
      HostConfig: {
        Binds: ['/var/run/docker.sock:/var/run/docker.sock', 'roverqa-host:/var/lib/roverqa-host'],
        RestartPolicy: { Name: 'unless-stopped' },
      },
    });
    const { ws } = await connect();
    ws.deliver('host.update', { request_id: 'u1', agent_image: null, supervisor_image: 'roverqa/host:0.2.0' });
    await sup.idle();
    expect(ws.of('update.result').map((m) => m.payload.state)).toEqual(['pulling', 'restarting']);
    expect(sup.replaced).toBe(true);
    expect(self.Name).toMatch(/^\/roverqa-host-old-\d+$/);
    const next = docker.find('roverqa-host')!;
    expect(next.Id).not.toBe(SELF);
    expect(next).toMatchObject({ Image: 'roverqa/host:0.2.0', State: 'running', Env: self.Env, HostConfig: self.HostConfig });

    // The new supervisor removes the old container on start.
    const nextSup = make(null);
    (nextSup as unknown as { o: { selfContainerId: string } }).o.selfContainerId = next.Id;
    await nextSup.cleanupOldSelf();
    expect(docker.containers.has(SELF)).toBe(false);
    expect(docker.containers.has(next.Id)).toBe(true);
  });

  it.each(['attacker/host:0.2.0', 'ghcr.io/attacker/roverqa/host:0.2.0', 'roverqa/host-evil:0.2.0', `alpine@sha256:${'a'.repeat(64)}`])(
    'refuses to replace itself with an image from another repository (%s)',
    async (image) => {
      const SELF = 'self'.padEnd(64, 'f');
      const { docker, connect, sup } = setup({ selfContainerId: SELF });
      docker.add({
        Id: SELF,
        Name: 'roverqa-host',
        Image: 'roverqa/host:0.1.0',
        Env: [],
        Labels: {},
        HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] },
      });
      const { ws } = await connect();
      ws.deliver('host.update', { request_id: 'u1', agent_image: null, supervisor_image: image });
      await sup.idle();
      expect(ws.of('update.result').at(-1)!.payload).toMatchObject({ state: 'failed', detail: expect.stringContaining('refusing') });
      expect(sup.replaced).toBe(false);
      expect(docker.find('roverqa-host')!.Id).toBe(SELF);
      expect(docker.images.has(image)).toBe(false);
    },
  );

  it.each([
    ['create', 'no space left on device'],
    ['start', 'port is already allocated'],
  ] as const)('a new supervisor container that fails to %s is removed and this one gets its name back', async (step, error) => {
    const SELF = 'self'.padEnd(64, 'f');
    const { docker, connect, sup } = setup({ selfContainerId: SELF });
    const self = docker.add({ Id: SELF, Name: 'roverqa-host', Image: 'roverqa/host:0.1.0', Labels: {} });
    const { ws } = await connect();
    if (step === 'start') docker.startError = error;
    else docker.createError = error;
    ws.deliver('host.update', { request_id: 'u1', agent_image: null, supervisor_image: 'roverqa/host:0.2.0' });
    await sup.idle();
    expect(ws.of('update.result').map((m) => m.payload.state)).toEqual(
      step === 'start' ? ['pulling', 'restarting', 'failed'] : ['pulling', 'failed'],
    );
    expect(ws.of('update.result').at(-1)!.payload.detail).toContain(error);
    expect(self.Name).toBe('/roverqa-host');
    expect([...docker.containers.values()].map((c) => c.Name)).toEqual(['/roverqa-host']);
    expect(sup.replaced).toBe(false);
  });

  it('accepts the same repository by tag or digest, with or without the Docker Hub prefix', () => {
    expect(imageRepository('roverqa/host:0.2.0')).toBe(imageRepository('docker.io/roverqa/host@sha256:abc'));
    expect(imageRepository('ghcr.io/o/roverqa/host:1')).toBe('ghcr.io/o/roverqa/host');
    expect(imageRepository('registry.example.com:5000/host')).toBe('registry.example.com:5000/host');
  });

  it('fails cleanly when not running in a visible container', async () => {
    const { connect, sup } = setup();
    const { ws } = await connect();
    ws.deliver('host.update', { request_id: 'u1', agent_image: null, supervisor_image: 'roverqa/host:0.2.0' });
    await sup.idle();
    expect(ws.of('update.result').at(-1)!.payload).toMatchObject({ state: 'failed', detail: expect.stringContaining('by hand') });
    expect(sup.replaced).toBe(false);
  });
});

describe('docker client helpers', () => {
  it('splits image references', () => {
    expect(splitImage('roverqa/agent')).toEqual({ fromImage: 'roverqa/agent', tag: 'latest' });
    expect(splitImage('registry.example.com:5000/app/rover:1.2')).toEqual({ fromImage: 'registry.example.com:5000/app/rover', tag: '1.2' });
    expect(splitImage('registry.example.com:5000/app/rover')).toEqual({ fromImage: 'registry.example.com:5000/app/rover', tag: 'latest' });
    expect(splitImage('app@sha256:abc')).toEqual({ fromImage: 'app@sha256:abc', tag: '' });
  });

  it('demuxes multiplexed logs and passes plain text through', () => {
    expect(demuxLogs(Buffer.concat([muxed('one\n'), muxed('two\n')]))).toBe('one\ntwo\n');
    expect(demuxLogs(Buffer.from('plain'))).toBe('plain');
  });
});

describe('enrollment and Docker messages an operator can act on', () => {
  /** A supervisor with its own control URL, join token and join answer. */
  function bare(o: { controlUrl: string; joinToken?: string | null; stateDir?: string; answer?: () => Response; fetchError?: Error }) {
    const stateDir = o.stateDir ?? mkdtempSync(join(tmpdir(), 'roverqa-host-'));
    dirs.push(stateDir);
    const logs: string[] = [];
    const urls: string[] = [];
    const sup: Supervisor = new Supervisor({
      controlUrl: o.controlUrl,
      joinToken: o.joinToken ?? null,
      joinTokenFile: null,
      stateDir,
      docker: new Docker(new FakeDocker().transport),
      version: '0.1.0',
      agentNetwork: 'roverqa',
      selfContainerId: null,
      fetch: (async (url: string) => {
        urls.push(url);
        if (o.fetchError) throw o.fetchError;
        return o.answer?.() ?? Response.json({ host_id: HOST, host_name: 'buildbox', credential: 'rqh_secretcredential' });
      }) as unknown as typeof fetch,
      sleep: async () => sup.stop(),
      log: (level, msg, extra) => logs.push(`${level} ${msg} ${JSON.stringify(extra ?? {})}`),
    });
    return { sup, logs, urls, stateDir };
  }

  it('a control URL spelled differently (trailing slash, case) keeps the stored credential', async () => {
    const first = bare({ controlUrl: 'http://control.example:8640', joinToken: 'rqj_jointoken' });
    await first.sup.credential();
    for (const controlUrl of ['http://control.example:8640/', 'HTTP://Control.Example:8640']) {
      const again = bare({ controlUrl, stateDir: first.stateDir });
      await expect(again.sup.credential()).resolves.toMatchObject({ credential: 'rqh_secretcredential' });
      expect(again.urls).toEqual([]);
    }
  });

  it('a credential for another control URL and no join token names both URLs and the way out', async () => {
    const first = bare({ controlUrl: 'http://control.example:8640', joinToken: 'rqj_jointoken' });
    await first.sup.credential();
    const err = await bare({ controlUrl: 'http://other.example:8640', stateDir: first.stateDir })
      .sup.credential()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FatalError);
    expect(String(err)).toMatch(
      /stored credential is for http:\/\/control\.example:8640, but ROVERQA_CONTROL_URL is http:\/\/other\.example:8640.*set it back.*join token/i,
    );
  });

  it.each([
    [
      'a web page (200 HTML)',
      () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      'HTTP 200, text/html',
    ],
    ['a 404', () => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } }), 'HTTP 404, text/plain'],
    ['JSON of another shape', () => Response.json({ hello: 'world' }), 'HTTP 200, application/json'],
  ])('a join URL that answers %s says the URL is not control, without zod text', async (_name, answer, what) => {
    const { sup } = bare({ controlUrl: 'http://control.example:8640/api', joinToken: 'rqj_jointoken', answer });
    const err = await sup.credential().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = String(err);
    expect(msg).toContain(`join failed: http://control.example:8640/api/api/v1/host/join did not answer like Rover control (${what})`);
    expect(msg).toContain("Set ROVERQA_CONTROL_URL to control's base URL, without a path");
    expect(msg).not.toMatch(/invalid_type|expected/);
  });

  it('a connection that fails names the control URL it tried', async () => {
    const { sup, logs } = bare({
      controlUrl: 'http://control.example:8640',
      joinToken: 'rqj_jointoken',
      fetchError: new TypeError('fetch failed'),
    });
    await sup.run({ status: false });
    expect(logs.find((l) => l.startsWith('warn connection failed'))).toContain('"control_url":"http://control.example:8640"');
  });

  it('Docker going away is logged once, naming the socket, and its coming back once', async () => {
    const { docker, connect, sup, logs } = setup({ dockerSocket: '/run/custom/docker.sock' });
    await connect();
    docker.downError = 'connect ENOENT /run/custom/docker.sock';
    docker.down = true;
    for (let i = 0; i < 3; i++) {
      sup.heartbeat();
      await sup.idle();
    }
    const down = logs.filter((l) => l.startsWith('warn Docker is not reachable'));
    expect(down).toHaveLength(1);
    expect(down[0]).toContain('/run/custom/docker.sock');
    expect(down[0]).toContain('-v /var/run/docker.sock:/run/custom/docker.sock');
    docker.down = false;
    sup.heartbeat();
    await sup.idle();
    expect(logs.filter((l) => l.startsWith('info Docker is reachable again'))).toHaveLength(1);
  });

  it('a socket the supervisor may not use (EACCES) gets a permission fix, not "mount the socket"', async () => {
    const { docker, connect, sup, logs } = setup();
    const { ws } = await connect();
    docker.downError = 'connect EACCES /var/run/docker.sock';
    docker.down = true;
    ws.deliver('doctor.run', { request_id: 'd1', image: IMAGE });
    await sup.idle();
    const check = ws.of('doctor.result')[0]!.payload.report.checks[0]!;
    expect(check).toMatchObject({ check: 'docker', status: 'fail' });
    expect(check.fix).toMatch(/permission/i);
    expect(check.fix).not.toContain('-v /var/run/docker.sock');
    sup.heartbeat();
    await sup.idle();
    expect(logs.find((l) => l.startsWith('warn Docker is not reachable'))).toMatch(/permission/i);
  });

  it('doctor: a missing agent network names ROVERQA_AGENT_NETWORK, without the Docker API path', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    const { ws } = await connect();
    docker.createError = 'network roverqa not found';
    ws.deliver('doctor.run', { request_id: 'd1', image: IMAGE });
    await sup.idle();
    const check = ws.of('doctor.result')[0]!.payload.report.checks.at(-1)!;
    expect(check).toMatchObject({ check: 'agent doctor', status: 'fail', detail: 'network roverqa not found' });
    expect(check.fix).toContain('ROVERQA_AGENT_NETWORK');
    expect(check.fix).not.toContain('FROM roverqa/agent');
  });

  it('an agent container that cannot start on a missing network says how to fix it', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    const { ws } = await connect();
    docker.createError = 'network roverqa not found';
    ws.deliver('agents.start', {
      request_id: 'r1',
      image: IMAGE,
      agents: [{ job_id: JOB_A, agent_name: 'a-1', agent_token: 'rqa_t', control_url: 'http://control:8640', env: {} }],
    });
    await sup.idle();
    const [result] = ws.of('agents.started')[0]!.payload.results;
    expect(result!.error).toMatch(/^network roverqa not found\. Set ROVERQA_AGENT_NETWORK/);
  });
});

describe('warm containers', () => {
  const W = 'io.roverqa.warm';
  const launch = (job: string, token: string, env: Record<string, string> = { EXTRA: '1' }) => ({
    job_id: job,
    agent_name: `buildbox-${token}`,
    agent_token: token,
    control_url: 'http://localhost:8640',
    env,
  });
  const start = async (sup: Supervisor, ws: FakeSocket, request: string, ...agents: ReturnType<typeof launch>[]) => {
    ws.deliver('agents.start', { request_id: request, image: IMAGE, agents });
    await sup.idle();
    await sup.warm.idle();
    return ws.of('agents.started').find((m) => m.payload.request_id === request)!.payload.results;
  };
  const warmOnes = (docker: FakeDocker) =>
    [...docker.containers.values()].filter((c) => c.Labels[W] && !c.Name.startsWith('/roverqa-agent-'));
  const running = (docker: FakeDocker) => [...docker.containers.values()].filter((c) => c.State === 'running').length;
  /** A heartbeat and whatever refill it starts. */
  const beat = async (sup: Supervisor, ws: FakeSocket) => {
    await answered(sup, ws);
    await sup.warm.idle();
    await sup.idle();
  };

  it('off by default: every job starts cold and nothing waits', async () => {
    const { docker, connect, sup } = setup();
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    expect(warmOnes(docker)).toEqual([]);
  });

  it('after a job, its project gets a warm container: booted, no job, no token, listed without a job', async () => {
    const { docker, connect, sup, logs } = setup({ warmApps: 1 });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    expect(warmOnes(docker)).toHaveLength(1);
    expect(w!.State).toBe('running');
    expect(w!.Name).toMatch(/^\/roverqa-warm-/);
    expect(w!.Cmd).toEqual(['warm']);
    expect(w!.Env).toEqual([
      'EXTRA=1',
      'ROVERQA_CONTROL_URL=http://control.example:8640',
      'ROVERQA_AGENT_TOKEN=warm-waiting-for-launch',
      'ROVERQA_LAUNCH_FILE=/run/roverqa-launch/launch.json',
      'ROVERQA_WARM_READY_FILE=/home/node/.roverqa-warm-ready',
    ]);
    expect(w!.Labels[L.job]).toBeUndefined();
    expect(w!.Labels[L.kind]).toBe('agent');
    expect(w!.HostConfig).toMatchObject({ NetworkMode: 'roverqa', Init: true });
    await beat(sup, ws);
    const status = ws.of('host.status').at(-1)!.payload;
    expect(status.containers).toContainEqual({ container_id: w!.Id, job_id: null, image: IMAGE, state: 'running', exit_code: null });
    expect(logs.join('\n')).toMatch(/warm container booting.*cold boot/);
  });

  it('the next job of the project takes it (launch file for the agent only, renamed), it is never reused, and a new one boots', async () => {
    const { docker, connect, sup, logs } = setup({ warmApps: 1 });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    const creates = docker.calls.filter((c) => c === 'POST /containers/create').length;
    const [b] = await start(sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB'));
    expect(b).toEqual({ job_id: JOB_B, container_id: w!.Id, error: null });
    expect(w!.Name).toBe(`/roverqa-agent-${JOB_B}`);
    expect(w!.Archives).toHaveLength(1);
    const { path, tar } = w!.Archives![0]!;
    expect(path).toBe('/run');
    const listing = execFileSync('tar', ['-tv', '--numeric-owner'], { input: tar, encoding: 'utf8' });
    expect(listing).toMatch(/^drwx------ 1000\/1000 .* roverqa-launch\/$/m);
    expect(listing).toMatch(/^-rw------- 1000\/1000 .* roverqa-launch\/launch\.json$/m);
    expect(JSON.parse(execFileSync('tar', ['-xO', 'roverqa-launch/launch.json'], { input: tar, encoding: 'utf8' }))).toEqual({
      agent_token: 'rqa_tokenB',
      agent_name: 'buildbox-rqa_tokenB',
      control_url: 'http://control.example:8640',
      env: { EXTRA: '1' },
    });
    // Both slots hold jobs now: no new warm container until one is free.
    expect(docker.calls.filter((c) => c === 'POST /containers/create').length).toBe(creates);
    expect(sup.warm.has(w!.Id)).toBe(false);
    expect(logs.join('\n')).not.toContain('rqa_token');

    // Job B ends: reported with its job (from the name), removed, never back in the pool.
    docker.exit(JOB_B, 0);
    await beat(sup, ws);
    expect(ws.of('agent.exited').map((m) => m.payload)).toContainEqual(expect.objectContaining({ job_id: JOB_B, container_id: w!.Id }));
    await beat(sup, ws);
    expect(docker.containers.has(w!.Id)).toBe(false);
    const [next] = warmOnes(docker);
    expect(next?.State).toBe('running');
    expect(next!.Id).not.toBe(w!.Id);
  });

  it('warm containers take free slots only, and give theirs up for a job of another project', async () => {
    const { docker, connect, sup } = setup({ warmApps: 2 });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA', { PROJECT: 'one' }));
    // max_agents 2: job A and one warm container, not the two the project could have.
    expect(warmOnes(docker)).toHaveLength(1);
    expect(running(docker)).toBe(2);
    const [w] = warmOnes(docker);
    const [b] = await start(sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB', { PROJECT: 'two' }));
    expect(b!.error).toBeNull();
    expect(docker.containers.has(w!.Id)).toBe(false);
    expect(docker.byJob(JOB_B)!.Labels[L.job]).toBe(JOB_B); // started cold
    expect(running(docker)).toBe(2);
  });

  it('while draining, warm containers are removed', async () => {
    const { docker, connect, sup } = setup({ warmApps: 1 });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    expect(warmOnes(docker)).toHaveLength(1);
    ws.deliver('host.config', { config: { ...config, draining: true } });
    await sup.idle();
    await beat(sup, ws);
    expect(warmOnes(docker)).toEqual([]);
  });

  it('a warm container that can no longer be used is removed and the job starts cold', async () => {
    const { docker, connect, sup } = setup({ warmApps: 1 });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    docker.archiveError = 'no such directory';
    const [b] = await start(sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB'));
    expect(b!.error).toBeNull();
    expect(docker.containers.has(w!.Id)).toBe(false);
    expect(docker.byJob(JOB_B)!.Labels[L.job]).toBe(JOB_B);
  });

  it('a project whose warm containers keep dying before a job comes stops getting them', async () => {
    const { docker, connect, sup, logs } = setup({ warmApps: 1, config: { max_agents: 3 } });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    for (let i = 0; i < 3; i++) {
      const [w] = warmOnes(docker);
      expect(w?.State).toBe('running');
      w!.State = 'exited';
      w!.ExitCode = 2;
      await beat(sup, ws);
      expect(docker.containers.has(w!.Id)).toBe(false);
    }
    expect(warmOnes(docker)).toEqual([]);
    expect(logs.join('\n')).toMatch(/warm containers keep failing for this project.*ROVERQA_WARM_APPS=0/);
    // Jobs of the project start cold from now on.
    await start(sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB'));
    expect(warmOnes(docker)).toEqual([]);
  });

  it('agents.stop and a reconnect find a claimed container by its name; a reconnect keeps the warm ones', async () => {
    const { docker, connect, sup } = setup({ warmApps: 1, config: { max_agents: 3 } });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    await start(sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB'));
    const [w2] = warmOnes(docker);
    expect(w2!.Id).not.toBe(w!.Id);
    ws.close(1001);
    await connect(sup, [JOB_A, JOB_B]);
    expect(docker.containers.has(w!.Id)).toBe(true); // job B's, found by name
    expect(docker.containers.has(w2!.Id)).toBe(true); // still waiting
    expect(sup.warm.has(w2!.Id)).toBe(true);
  });

  it('agents.stop stops a claimed container', async () => {
    const { docker, connect, sup } = setup({ warmApps: 1 });
    const { ws } = await connect();
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    await start(sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB'));
    ws.deliver('agents.stop', { job_ids: [JOB_B], grace_ms: 1000 });
    await sup.idle();
    expect(docker.containers.has(w!.Id)).toBe(false);
    expect(docker.byJob(JOB_A)?.State).toBe('running');
  });

  it('a job never takes a booting warm container before it is ready: it waits for it, and the log reports how it got it', async () => {
    const { docker, connect, sup, logs } = setup({ warmApps: 1, startDeadlineMs: 5_000 });
    const { ws } = await connect();
    docker.warmBoots = 'booting';
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    expect(sup.warm.stats().pool).toEqual({ ready: 0, booting: 1 });
    // The job comes while the app still boots: it waits, and the container gets its launch file only once ready.
    ws.deliver('agents.start', { request_id: 'r2', image: IMAGE, agents: [launch(JOB_B, 'rqa_tokenB')] });
    await new Promise((r) => setTimeout(r, 300));
    expect(w!.Archives ?? []).toEqual([]);
    expect(ws.of('agents.started').filter((m) => m.payload.request_id === 'r2')).toEqual([]);
    docker.ready(w!.Id);
    await eventually(() => ws.of('agents.started').some((m) => m.payload.request_id === 'r2'));
    const [b] = ws.of('agents.started').find((m) => m.payload.request_id === 'r2')!.payload.results;
    expect(b).toEqual({ job_id: JOB_B, container_id: w!.Id, error: null });
    expect(w!.Archives).toHaveLength(1);
    expect(logs.join('\n')).toMatch(/agent container started.*"hit":"booting"/);
    expect(sup.warm.stats().claims).toEqual({ ready: 0, booting: 1, cold: 1 });
  });

  it('a job whose booting warm container is not ready before its start deadline starts cold', async () => {
    const { docker, connect, sup } = setup({ warmApps: 1, startDeadlineMs: 1_000, config: { max_agents: 3 } });
    const { ws } = await connect();
    docker.warmBoots = 'booting';
    await start(sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    const [w] = warmOnes(docker);
    ws.deliver('agents.start', { request_id: 'r2', image: IMAGE, agents: [launch(JOB_B, 'rqa_tokenB')] });
    await eventually(() => ws.of('agents.started').some((m) => m.payload.request_id === 'r2'));
    expect(docker.byJob(JOB_B)!.Labels[L.job]).toBe(JOB_B); // started cold
    expect(w!.Archives ?? []).toEqual([]);
    expect(sup.warm.has(w!.Id)).toBe(true); // still booting, for the next job
  });

  it('another refill method can stand in for the cold boot (the checkpoint/restore extension point)', async () => {
    const fills: string[] = [];
    let docker: FakeDocker | null = null;
    const refill: RefillMethod = {
      name: 'restore',
      fill: async (spec, name) => {
        fills.push(name);
        return docker!.add({ Name: name, Image: spec.Image, Labels: spec.Labels ?? {}, Cmd: spec.Cmd ?? null }).Id;
      },
    };
    const s = setup({ warmApps: 1, refill });
    docker = s.docker;
    const { ws } = await s.connect();
    await start(s.sup, ws, 'r1', launch(JOB_A, 'rqa_tokenA'));
    expect(fills).toHaveLength(1);
    expect(warmOnes(s.docker)[0]!.Name).toBe(`/${fills[0]}`);
    expect(s.logs.join('\n')).toMatch(/warm container booting.*restore/);
    // The restored container is claimed like a booted one.
    const [b] = await start(s.sup, ws, 'r2', launch(JOB_B, 'rqa_tokenB'));
    expect(s.docker.find(b!.container_id!)!.Name).toBe(`/roverqa-agent-${JOB_B}`);
    expect(s.docker.find(b!.container_id!)!.Archives).toHaveLength(1);
  });
});

describe('app health', () => {
  const app = { key: 'net:http://app-1:8080', url: 'http://app-1:8080/health', inside_agent: false };

  it('hello says the supervisor checks app health', async () => {
    const { connect } = setup();
    const { ws } = await connect();
    expect(ws.of('host.hello')[0]!.payload.features).toEqual(['app_health']);
  });

  it('apps.watch checks the apps from the agent network at once and publishes apps.health', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    docker.appReach = (_url, where) => (where === 'probe' ? { status: 200, ms: 5 } : { error: 'ECONNREFUSED' });
    const { ws } = await connect();
    ws.deliver('apps.watch', { targets: [app], interval_ms: 60_000 });
    await until(() => ws.of('apps.health').length > 0);
    expect(ws.of('apps.health')[0]!.payload).toMatchObject({
      request_id: null,
      results: [{ key: app.key, status: 'ok', http_status: 200, via: 'probe', trigger: 'interval' }],
    });
    ws.deliver('apps.check', { request_id: 'chk1', keys: [app.key] });
    await until(() => ws.of('apps.health').length > 1);
    expect(ws.of('apps.health')[1]!.payload).toMatchObject({ request_id: 'chk1', results: [{ trigger: 'request' }] });
    sup.stop();
  });

  it('a job of an app starting checks the app with trigger job_start', async () => {
    const { docker, connect, sup } = setup();
    docker.images.add(IMAGE);
    docker.appReach = () => ({ error: 'ENOTFOUND' });
    const { ws } = await connect();
    ws.deliver('agents.start', {
      request_id: 'r1',
      image: IMAGE,
      agents: [{ job_id: JOB_A, agent_name: 'a-1', agent_token: 'rqa_t', control_url: 'http://control:8640', env: {}, app }],
    });
    await sup.idle();
    await until(() => ws.of('apps.health').length > 0);
    expect(ws.of('apps.health')[0]!.payload.results).toMatchObject([
      { key: app.key, status: 'error', reason: 'ENOTFOUND', trigger: 'job_start' },
    ]);
    sup.stop();
  });
});
