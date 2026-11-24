// roverqa-host: the supervisor on an agent host.
//
//   first start: POST /host/join {join_token} → host credential, kept in <state dir>/credential.json (0600)
//   then: WebSocket OUT to control (never listens) → host.hello → host.welcome {config, keep_job_ids}
//   agents.start → one fresh container per job (agent token + control URL as env) → agents.started
//   every heartbeat: host.status {resources, docker, containers}; exited job containers → agent.exited + removed
//
// The supervisor never sees the Claude token or job data: agents get those from control over their own socket.
import { chmodSync, existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { join } from 'node:path';
import {
  type AgentContainer,
  type AgentLaunch,
  CloseCode,
  HOST_CONTAINER_LABELS,
  HOST_JOIN_PATH,
  HOST_PROTOCOL_VERSION,
  HOST_WS_PATH,
  HostControlMessage,
  type HostDocker,
  HostJoinResponse,
  type HostMessage,
  type HostResources,
  type HostRuntimeConfig,
} from '@roverqa/shared';
import WebSocket from 'ws';
import type { ContainerSummary, Docker } from './docker.js';
import { runHostDoctor } from './doctor.js';

export const DEFAULT_STATE_DIR = '/var/lib/roverqa-host';
export const AGENT_CONTAINER_PREFIX = 'roverqa-agent-';

type Level = 'debug' | 'info' | 'warn' | 'error';
type Ctl = HostControlMessage;
type Payload<T extends Ctl['type']> = Extract<Ctl, { type: T }>['payload'];

/** The bits of a `ws` WebSocket the supervisor uses (a fake in tests). */
export interface HostSocket {
  on(event: 'open', cb: () => void): unknown;
  on(event: 'message', cb: (data: { toString(): string }) => void): unknown;
  on(event: 'close', cb: (code: number, reason: { toString(): string }) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SupervisorOptions {
  /** Control's URL as this host reaches it. */
  controlUrl: string;
  /** URL agent containers dial; default: the control_url control sends with each job. */
  agentControlUrl?: string | null;
  /** Single-use join token; only needed until the credential is stored. */
  joinToken?: string | null;
  stateDir?: string;
  docker: Docker;
  version: string;
  /** Docker network for agent containers (e.g. the one control runs in). Default: Docker's default bridge. */
  agentNetwork?: string | null;
  agentShmMb?: number;
  /** This supervisor's own container id (for self-update and cleanup); null when not in a container. */
  selfContainerId?: string | null;
  fetch?: typeof fetch;
  openSocket?: (url: string, headers: Record<string, string>) => HostSocket;
  resources?: () => HostResources;
  now?: () => Date;
  log?: (level: Level, msg: string, extra?: Record<string, unknown>) => void;
}

interface Credential {
  host_id: string;
  host_name: string;
  credential: string;
  control_url: string;
}

/** Fatal: retrying won't help (revoked, bad credential, used join token). */
export class FatalError extends Error {}

export function measureResources(dir: string, now: Date): HostResources {
  const n = Math.max(1, cpus().length);
  let disk = { total: 0, free: 0 };
  try {
    const s = statfsSync(dir);
    disk = { total: Math.round((s.blocks * s.bsize) / 1048576), free: Math.round((s.bavail * s.bsize) / 1048576) };
  } catch {
    // unknown
  }
  const mb = (b: number) => Math.round(b / 1048576);
  return {
    cpu_count: n,
    cpu_load_pct: Math.min(100, Math.max(0, Math.round(((loadavg()[0] ?? 0) / n) * 100))),
    mem_total_mb: mb(totalmem()),
    mem_used_mb: mb(totalmem() - freemem()),
    disk_total_mb: disk.total,
    disk_free_mb: disk.free,
    measured_at: now.toISOString(),
  };
}

const STATES = new Set<AgentContainer['state']>(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);

export class Supervisor {
  private ws: HostSocket | null = null;
  private cred: Credential | null = null;
  config: HostRuntimeConfig | null = null;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  /** Set once self-update started a replacement: don't reconnect. */
  replaced = false;
  private readonly stateDir: string;

  constructor(private o: SupervisorOptions) {
    this.stateDir = o.stateDir ?? DEFAULT_STATE_DIR;
  }

  private now() {
    return this.o.now?.() ?? new Date();
  }
  private log(level: Level, msg: string, extra?: Record<string, unknown>) {
    this.o.log?.(level, msg, extra);
  }
  get hostId(): string | null {
    return this.cred?.host_id ?? null;
  }

  // ------------------------------------------------------------------------------------------- enrollment

  private credFile() {
    return join(this.stateDir, 'credential.json');
  }

  /** The stored host credential, or a join (exchanging the join token) on first start. */
  async credential(): Promise<Credential> {
    if (this.cred) return this.cred;
    if (existsSync(this.credFile())) {
      const c = JSON.parse(readFileSync(this.credFile(), 'utf8')) as Credential;
      if (c.control_url === this.o.controlUrl) {
        this.cred = c;
        return c;
      }
      this.log('warn', 'stored credential is for another control URL; joining again', { stored: c.control_url });
    }
    if (!this.o.joinToken) {
      throw new FatalError(
        'no host credential stored and no ROVERQA_JOIN_TOKEN set. Create a join token in the dashboard (Hosts → Add host).',
      );
    }
    const docker = await this.dockerState(null);
    const hostname = docker.reachable
      ? await this.o.docker.info().then(
          (i) => i.Name,
          () => 'unknown',
        )
      : 'unknown';
    const res = await (this.o.fetch ?? fetch)(this.o.controlUrl.replace(/\/$/, '') + HOST_JOIN_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ join_token: this.o.joinToken, hostname, platform: 'docker', supervisor_version: this.o.version }),
    });
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!res.ok) {
      const msg = body?.error?.message ?? `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 400) throw new FatalError(`join failed: ${msg}`);
      throw new Error(`join failed: ${msg}`);
    }
    const j = HostJoinResponse.parse(body);
    const c: Credential = { host_id: j.host_id, host_name: j.host_name, credential: j.credential, control_url: this.o.controlUrl };
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(this.credFile(), JSON.stringify(c), { mode: 0o600 });
    chmodSync(this.credFile(), 0o600);
    this.log('info', 'joined control', { host_id: c.host_id, host_name: c.host_name });
    this.cred = c;
    return c;
  }

  // ------------------------------------------------------------------------------------------- connection

  /**
   * Connect once and serve until the socket closes. Resolves with the close code.
   * Throws FatalError for close codes that mean "stop" (revoked, bad credential).
   */
  async connect(): Promise<number> {
    const cred = await this.credential();
    const url = `${this.o.controlUrl.replace(/\/$/, '').replace(/^http/, 'ws')}${HOST_WS_PATH}`;
    const open = this.o.openSocket ?? defaultOpenSocket;
    const ws = open(url, { authorization: `Bearer ${cred.credential}` });
    this.ws = ws;
    const code = await new Promise<number>((resolve) => {
      ws.on('open', () => {
        this.enqueue(() => this.hello());
      });
      ws.on('message', (d) => {
        this.enqueue(() => this.onFrame(d.toString()));
      });
      ws.on('error', (e) => this.log('warn', 'socket error', { error: e.message }));
      ws.on('close', (c, reason) => {
        this.log('info', 'disconnected from control', { code: c, reason: reason.toString() });
        resolve(c);
      });
    });
    this.ws = null;
    await this.queue;
    if (code === CloseCode.revoked)
      throw new FatalError('this host was revoked in the dashboard. Remove the container; add the host again to re-enroll.');
    if (code === CloseCode.badToken)
      throw new FatalError('control does not know this host credential. Delete the roverqa-host volume and enroll again.');
    if (code === CloseCode.versionUnsupported)
      throw new FatalError('control does not support this supervisor version. Update the roverqa/host image.');
    return code;
  }

  /** Reconnect forever with backoff (1 s → 30 s). Returns only on a fatal error or after self-update. */
  async run(timers = { status: true }): Promise<void> {
    let delay = 1000;
    // Status doubles as the heartbeat: every heartbeat_interval_ms control asked for in welcome.
    let status: NodeJS.Timeout | null = null;
    const schedule = () => {
      status = setTimeout(() => {
        this.enqueue(() => this.sendStatus());
        schedule();
      }, this.config?.heartbeat_interval_ms ?? 15_000);
      status.unref();
    };
    if (timers.status) schedule();
    try {
      await this.cleanupOldSelf();
      for (;;) {
        const started = Date.now();
        try {
          await this.connect();
        } catch (e) {
          if (e instanceof FatalError) throw e;
          this.log('warn', 'connection failed', { error: (e as Error).message });
        }
        if (this.replaced) return;
        if (Date.now() - started > 60_000) delay = 1000;
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(30_000, delay * 2);
      }
    } finally {
      if (status) clearTimeout(status);
    }
  }

  private enqueue(fn: () => Promise<void> | void): void {
    this.queue = this.queue.then(fn).catch((e) => this.log('error', 'handler failed', { error: (e as Error).message }));
  }

  /** Wait until every queued frame handler ran (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  private send(type: HostMessage['type'], payload: unknown): void {
    this.ws?.send(
      JSON.stringify({
        v: HOST_PROTOCOL_VERSION,
        id: `${this.now().getTime()}-${++this.seq}`,
        ts: this.now().toISOString(),
        type,
        payload,
      }),
    );
  }

  private async hello(): Promise<void> {
    const state = await this.state(false);
    const info = state.docker.reachable ? await this.o.docker.info().catch(() => null) : null;
    this.send('host.hello', {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: this.cred!.host_id,
      supervisor_version: this.o.version,
      platform: 'docker',
      hostname: info?.Name ?? 'unknown',
      ...state,
    });
  }

  private async onFrame(raw: string): Promise<void> {
    const msg = HostControlMessage.parse(JSON.parse(raw));
    switch (msg.type) {
      case 'host.welcome':
        this.config = msg.payload.config;
        this.log('info', 'connected to control', { host_id: msg.payload.host_id, max_agents: this.config.max_agents });
        await this.gc(msg.payload.keep_job_ids);
        await this.sendStatus();
        return;
      case 'host.reject':
        this.log('error', `control rejected this host: ${msg.payload.message}`, { code: msg.payload.code });
        return;
      case 'host.config':
        this.config = msg.payload.config;
        return;
      case 'agents.start':
        await this.startAgents(msg.payload);
        return;
      case 'agents.stop':
        await this.stopAgents(msg.payload.job_ids, msg.payload.grace_ms);
        await this.sendStatus();
        return;
      case 'doctor.run':
        await this.doctor(msg.payload);
        return;
      case 'host.update':
        await this.update(msg.payload);
        return;
    }
  }

  // ------------------------------------------------------------------------------------------- state

  private agentLabels(): string[] {
    return [`${HOST_CONTAINER_LABELS.kind}=agent`, `${HOST_CONTAINER_LABELS.host}=${this.cred!.host_id}`];
  }

  private async agentContainers(): Promise<ContainerSummary[]> {
    return this.o.docker.list({ label: this.agentLabels() });
  }

  private async dockerState(image: string | null): Promise<HostDocker> {
    try {
      const version = await this.o.docker.version();
      return { reachable: true, version, image_present: image ? await this.o.docker.imageExists(image) : null, error: null };
    } catch (e) {
      return { reachable: false, version: null, image_present: null, error: (e as Error).message };
    }
  }

  private resources(): HostResources {
    return this.o.resources?.() ?? measureResources(this.stateDir, this.now());
  }

  /**
   * Resources, docker state and the agent containers. With `reportExits`, job containers that stopped are reported
   * (agent.exited) and removed instead of listed.
   */
  private async state(reportExits: boolean): Promise<{ resources: HostResources; docker: HostDocker; containers: AgentContainer[] }> {
    const docker = await this.dockerState(this.config?.agent_image ?? null);
    const containers: AgentContainer[] = [];
    if (docker.reachable) {
      for (const c of await this.agentContainers()) {
        const jobId = c.Labels[HOST_CONTAINER_LABELS.job] ?? null;
        const state = (STATES.has(c.State as AgentContainer['state']) ? c.State : 'dead') as AgentContainer['state'];
        let exitCode: number | null = null;
        let detail: string | null = null;
        if (state === 'exited' || state === 'dead') {
          const i = await this.o.docker.inspect(c.Id);
          exitCode = i?.State.ExitCode ?? null;
          detail = i?.State.OOMKilled ? 'out of memory' : i?.State.Error || null;
          if (reportExits && jobId) {
            this.send('agent.exited', { job_id: jobId, container_id: c.Id, exit_code: exitCode, detail });
            await this.o.docker.remove(c.Id);
            this.log('info', 'agent container exited', { job_id: jobId, exit_code: exitCode });
            continue;
          }
        }
        containers.push({ container_id: c.Id, job_id: jobId, image: c.Image, state, exit_code: exitCode });
      }
    }
    return { resources: this.resources(), docker, containers };
  }

  async sendStatus(): Promise<void> {
    if (!this.ws || !this.config) return;
    this.send('host.status', await this.state(true));
  }

  /** After welcome: remove agent containers of jobs control no longer expects (orphans of a crash or restart). */
  private async gc(keep: string[]): Promise<void> {
    const keepSet = new Set(keep);
    const docker = await this.dockerState(null);
    if (!docker.reachable) return;
    for (const c of await this.agentContainers()) {
      const job = c.Labels[HOST_CONTAINER_LABELS.job];
      if (job && keepSet.has(job)) continue;
      await this.o.docker.remove(c.Id);
      this.log('info', 'removed orphan agent container', { container_id: c.Id.slice(0, 12), job_id: job ?? null });
    }
    for (const c of await this.o.docker.list({
      label: [`${HOST_CONTAINER_LABELS.kind}=doctor`, `${HOST_CONTAINER_LABELS.host}=${this.cred!.host_id}`],
    })) {
      await this.o.docker.remove(c.Id);
    }
  }

  // ------------------------------------------------------------------------------------------- agents

  private pulling = new Map<string, Promise<void>>();

  /** Pull the image if it isn't here (one pull per image at a time). */
  async ensureImage(image: string): Promise<void> {
    if (await this.o.docker.imageExists(image)) return;
    let p = this.pulling.get(image);
    if (!p) {
      this.log('info', 'pulling image', { image });
      p = this.o.docker.pull(image).finally(() => this.pulling.delete(image));
      this.pulling.set(image, p);
    }
    await p;
  }

  private agentSpec(image: string, a: AgentLaunch) {
    return {
      Image: image,
      Cmd: ['run', '--once'],
      Env: [
        ...Object.entries(a.env).map(([k, v]) => `${k}=${v}`),
        // The URL this supervisor reaches control on (and the doctor checks), not control's advertised public URL:
        // that one is often the dashboard's address (localhost, a proxy) and unreachable from an agent container.
        `ROVERQA_CONTROL_URL=${this.o.agentControlUrl ?? this.o.controlUrl}`,
        `ROVERQA_AGENT_TOKEN=${a.agent_token}`,
        `ROVERQA_AGENT_NAME=${a.agent_name}`,
      ],
      Labels: {
        [HOST_CONTAINER_LABELS.kind]: 'agent',
        [HOST_CONTAINER_LABELS.host]: this.cred!.host_id,
        [HOST_CONTAINER_LABELS.job]: a.job_id,
      },
      HostConfig: {
        ShmSize: (this.o.agentShmMb ?? 1024) * 1048576,
        ...(this.o.agentNetwork ? { NetworkMode: this.o.agentNetwork } : {}),
      },
    };
  }

  private async startAgents(p: Payload<'agents.start'>): Promise<void> {
    const results: { job_id: string; container_id: string | null; error: string | null }[] = [];
    let imageError: string | null = null;
    try {
      await this.ensureImage(p.image);
    } catch (e) {
      imageError = `image ${p.image}: ${(e as Error).message}`;
    }
    for (const a of p.agents) {
      if (imageError) {
        results.push({ job_id: a.job_id, container_id: null, error: imageError });
        continue;
      }
      const name = AGENT_CONTAINER_PREFIX + a.job_id;
      let id: string | null = null;
      try {
        await this.o.docker.remove(name); // a leftover with the same name (retry of the same job)
        id = await this.o.docker.create(name, this.agentSpec(p.image, a));
        await this.o.docker.start(id);
        results.push({ job_id: a.job_id, container_id: id, error: null });
        this.log('info', 'agent container started', { job_id: a.job_id, container_id: id.slice(0, 12) });
      } catch (e) {
        if (id) await this.o.docker.remove(id).catch(() => {});
        results.push({ job_id: a.job_id, container_id: null, error: (e as Error).message });
        this.log('warn', 'agent container did not start', { job_id: a.job_id, error: (e as Error).message });
      }
    }
    this.send('agents.started', { request_id: p.request_id, results });
  }

  private async stopAgents(jobIds: string[], graceMs: number): Promise<void> {
    const wanted = new Set(jobIds);
    for (const c of await this.agentContainers()) {
      const job = c.Labels[HOST_CONTAINER_LABELS.job];
      if (!job || !wanted.has(job)) continue;
      await this.o.docker.stop(c.Id, graceMs);
      await this.o.docker.remove(c.Id);
      this.log('info', 'agent container stopped', { job_id: job });
    }
  }

  // ------------------------------------------------------------------------------------------- doctor & update

  private async doctor(p: Payload<'doctor.run'>): Promise<void> {
    const report = await runHostDoctor(
      {
        docker: this.o.docker,
        hostId: this.cred!.host_id,
        agentControlUrl: this.o.agentControlUrl ?? this.o.controlUrl,
        agentNetwork: this.o.agentNetwork ?? null,
        diskFreeMb: () => this.resources().disk_free_mb,
        now: () => this.now(),
        ensureImage: (image) => this.ensureImage(image),
      },
      p.image,
    );
    this.send('doctor.result', { request_id: p.request_id, report });
    await this.sendStatus();
  }

  private async update(p: Payload<'host.update'>): Promise<void> {
    const result = (state: 'pulling' | 'restarting' | 'done' | 'failed', detail: string | null) =>
      this.send('update.result', { request_id: p.request_id, state, detail });
    try {
      result('pulling', null);
      if (p.agent_image) await this.o.docker.pull(p.agent_image);
      if (!p.supervisor_image) {
        result('done', p.agent_image ? `pulled ${p.agent_image}` : null);
        await this.sendStatus();
        return;
      }
      await this.replaceSelf(p.supervisor_image, () => result('restarting', `starting ${p.supervisor_image}`));
    } catch (e) {
      result('failed', (e as Error).message);
    }
  }

  private selfName(name: string) {
    return name.replace(/^\//, '');
  }

  /**
   * Best-effort self-update: pull the new image, rename this container out of the way, start a copy of it from the
   * new image (same env, mounts, restart policy, network), then let the new supervisor remove this one.
   */
  async replaceSelf(image: string, beforeSwitch: () => void): Promise<void> {
    const id = this.o.selfContainerId;
    const self = id ? await this.o.docker.inspect(id) : null;
    if (!self) throw new Error('the supervisor does not run in a container it can see; update it by hand (docker pull + docker run)');
    await this.o.docker.pull(image);
    const name = this.selfName(self.Name);
    const old = `${name}-old-${this.now().getTime()}`;
    await this.o.docker.rename(self.Id, old);
    let newId: string | null = null;
    try {
      newId = await this.o.docker.create(name, {
        Image: image,
        Env: self.Config.Env ?? [],
        Cmd: self.Config.Cmd ?? undefined,
        Labels: self.Config.Labels ?? {},
        HostConfig: self.HostConfig,
      });
      beforeSwitch();
      await this.o.docker.start(newId);
    } catch (e) {
      if (newId) await this.o.docker.remove(newId).catch(() => {});
      await this.o.docker.rename(self.Id, name).catch(() => {});
      throw e;
    }
    this.replaced = true;
    this.log('info', 'started the updated supervisor; this one will be removed by it', { image });
  }

  /** On start: remove a previous supervisor container left behind by a self-update (`<name>-old-<ts>`). */
  async cleanupOldSelf(): Promise<void> {
    const id = this.o.selfContainerId;
    if (!id) return;
    try {
      const self = await this.o.docker.inspect(id);
      if (!self) return;
      const name = this.selfName(self.Name);
      for (const c of await this.o.docker.list({ name: [`${name}-old-`] })) {
        if (c.Id === self.Id || !c.Names.some((n) => this.selfName(n).startsWith(`${name}-old-`))) continue;
        await this.o.docker.remove(c.Id);
        this.log('info', 'removed the previous supervisor container', { name: c.Names[0] });
      }
    } catch (e) {
      this.log('warn', 'could not clean up the previous supervisor', { error: (e as Error).message });
    }
  }
}

function defaultOpenSocket(url: string, headers: Record<string, string>): HostSocket {
  return new WebSocket(url, { headers }) as unknown as HostSocket;
}
