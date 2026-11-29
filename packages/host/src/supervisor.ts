// roverqa-host: the supervisor on an agent host.
//
//   first start: POST /host/join {join_token} → host credential, kept in <state dir>/credential.json (0600)
//   then: WebSocket OUT to control (never listens) → host.hello → host.welcome {config, keep_job_ids}
//   agents.start → one fresh container per job (agent token + control URL as env) → agents.started
//   every heartbeat, and as soon as a job container exits: host.status {resources, docker, containers}
//   a job container that exited → agent.exited, then removed once control answered after it (exits.ts)
//
// The supervisor never sees the Claude token or job data: agents get those from control over their own socket.
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import {
  AGENT_OUTPUT_MAX_CHARS,
  AGENT_OUTPUT_TAIL_LINES,
  type AgentContainer,
  type AgentLaunch,
  CloseCode,
  errorMessage,
  HOST_CONTAINER_LABELS,
  HOST_JOIN_PATH,
  HOST_PROTOCOL_VERSION,
  HOST_WS_PATH,
  HostControlMessage,
  type HostDocker,
  HostJoinResponse,
  type HostMessage,
  type HostPayload,
  type HostResources,
  type HostRuntimeConfig,
  hostFrame,
  id,
  imageRepository,
  MISSED_HEARTBEATS_OFFLINE,
} from '@roverqa/shared';
import WebSocket from 'ws';
import { CredentialStore, type StoredCredential } from './credential-store.js';
import { type ContainerSummary, type Docker, DockerError } from './docker.js';
import { runHostDoctor } from './doctor.js';
import { type Exit, ExitLedger } from './exits.js';

export const DEFAULT_STATE_DIR = '/var/lib/roverqa-host';
/** How long serve() waits after a fatal error before it returns. */
export const FATAL_WAIT_MS = 60_000;
export const AGENT_CONTAINER_PREFIX = 'roverqa-agent-';
/**
 * An agents.start that isn't done after this (mostly: a slow image pull) is reported as failed and its container is
 * never created. Below control's 3-minute start timeout, after which control has given up on the start and revoked
 * the job's agent token. The pull goes on, so the next start finds the image.
 */
export const START_DEADLINE_MS = 150_000;
const STOP_SLACK_MS = 30_000;
/** Bounds for durations from control: heartbeat interval (default 15 s) and stop grace (default 60 s). */
export const HEARTBEAT_MIN_MS = 1_000;
export const HEARTBEAT_MAX_MS = 300_000;
export const MAX_STOP_GRACE_MS = 600_000;

/**
 * A duration from control, kept within [min, max] before it reaches a timer. A delay over 2^31 - 1 ms fires after
 * 1 ms in Node, and a tiny interval floods control. NaN takes the minimum.
 */
function boundedMs(ms: number, min: number, max: number): number {
  if (!(ms >= min)) return min;
  if (ms > max) return max;
  return ms;
}

const withBoundedHeartbeat = (c: HostRuntimeConfig): HostRuntimeConfig => ({
  ...c,
  heartbeat_interval_ms: boundedMs(c.heartbeat_interval_ms, HEARTBEAT_MIN_MS, HEARTBEAT_MAX_MS),
});

/** Rejects with `message` after `ms`; `p` goes on (and its rejection stays handled). */
function withDeadline<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(0, ms));
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

type Level = 'debug' | 'info' | 'warn' | 'error';
type Ctl = HostControlMessage;
type Payload<T extends Ctl['type']> = Extract<Ctl, { type: T }>['payload'];

/** The bits of a `ws` WebSocket the supervisor uses (a fake in tests). */
export interface HostSocket {
  on(event: 'open', cb: () => void): unknown;
  on(event: 'message', cb: (data: { toString(): string }) => void): unknown;
  on(event: 'close', cb: (code: number, reason: { toString(): string }) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  on(event: 'pong', cb: () => void): unknown;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping(): void;
  /** Drop the connection at once, without a closing handshake (the peer may be gone). */
  terminate(): void;
}

export interface SupervisorOptions {
  /** Control's URL as this host reaches it. */
  controlUrl: string;
  /**
   * URL agent containers dial. Default: `controlUrl`, the URL this host reaches control at. The `control_url` in
   * agents.start (control's public URL) is not used: from a host's network it is often not the right address.
   */
  agentControlUrl?: string | null;
  /** Single-use join token; only needed until the credential is stored. */
  joinToken?: string | null;
  /**
   * File with the join token (e.g. written by the compose bootstrap), read whenever a join is needed. Used when
   * `joinToken` is not set.
   */
  joinTokenFile?: string | null;
  stateDir?: string;
  docker: Docker;
  version: string;
  /**
   * Docker network for agent containers (e.g. the one control runs in). Default: Docker's default bridge.
   * `self`: the network this supervisor's own container is on (compose: the stack's network, wherever it is).
   */
  agentNetwork?: string | null;
  agentShmMb?: number;
  /** This supervisor's own container id (for self-update and cleanup); null when not in a container. */
  selfContainerId?: string | null;
  fetch?: typeof fetch;
  openSocket?: (url: string, headers: Record<string, string>) => HostSocket;
  resources?: () => HostResources;
  /** How long an agents.start, or a doctor or update pull, may take before it is reported as failed (START_DEADLINE_MS). */
  startDeadlineMs?: number;
  /** How long past its grace a `docker stop` may take before the container is killed (default 30 s). */
  stopSlackMs?: number;
  now?: () => Date;
  /** Monotonic milliseconds for durations (default Date.now). */
  clock?: () => number;
  /** Wait `ms` (reconnect backoff, fatal wait). Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
  log?: (level: Level, msg: string, extra?: Record<string, unknown>) => void;
}

type Credential = StoredCredential;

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

interface Snapshot {
  resources: HostResources;
  docker: HostDocker;
  containers: AgentContainer[];
  /** Exited job containers with what inspect said about them. */
  exited: Omit<Exit, 'output'>[];
}

const STATES = new Set<AgentContainer['state']>(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);

export class Supervisor {
  /** The socket once it is open, until it closes: frames go only here. */
  private live: HostSocket | null = null;
  private cred: Credential | null = null;
  config: HostRuntimeConfig | null = null;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;
  /** Set once self-update started a replacement: don't reconnect. */
  replaced = false;
  private readonly stateDir: string;
  private readonly store: CredentialStore;

  constructor(private o: SupervisorOptions) {
    this.stateDir = o.stateDir ?? DEFAULT_STATE_DIR;
    this.store = new CredentialStore(this.stateDir);
  }

  private lastHeard = 0;
  private clock(): number {
    return this.o.clock?.() ?? Date.now();
  }
  private now() {
    return this.o.now?.() ?? new Date();
  }
  private log(level: Level, msg: string, extra?: Record<string, unknown>) {
    this.o.log?.(level, msg, extra);
    // Warnings and errors also go to control (its log names the host), while the socket is open.
    if (level === 'warn' || level === 'error') {
      const detail = typeof extra?.error === 'string' ? `: ${extra.error}` : '';
      this.send('log', { level, message: `${msg}${detail}`.slice(0, 2000) });
    }
  }
  get hostId(): string | null {
    return this.cred?.host_id ?? null;
  }

  // ------------------------------------------------------------------------------------------- enrollment

  /**
   * The stored host credential, or a join (exchanging the join token) on first start. A file that can't be read is
   * set aside and treated as missing: the host joins again if it has a join token.
   */
  async credential(): Promise<Credential> {
    if (this.cred) return this.cred;
    const stored = this.store.read();
    let unreadable: string | null = null;
    if (stored.state === 'ok') {
      const c = stored.credential;
      if (c.control_url === this.o.controlUrl) {
        this.cred = c;
        return c;
      }
      this.log('warn', 'stored credential is for another control URL; joining again', { stored: c.control_url });
    } else if (stored.state === 'corrupt') {
      unreadable = this.store.setAside();
      this.log('warn', 'the stored host credential is unreadable; set aside, joining again', { error: stored.error, moved_to: unreadable });
    }
    const joinToken = this.joinToken();
    if (!joinToken) {
      throw new FatalError(
        unreadable
          ? `the stored host credential was unreadable (moved to ${unreadable}) and no join token is set. Create a new join token in the dashboard (Hosts → Add host) or remove the host and add it again.`
          : 'no host credential stored and no ROVERQA_JOIN_TOKEN set. Create a join token in the dashboard (Hosts → Add host).',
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
      body: JSON.stringify({ join_token: joinToken, hostname, platform: 'docker', supervisor_version: this.o.version }),
    });
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    if (!res.ok) {
      const msg = body?.error?.message ?? `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 400) throw new FatalError(`join failed: ${msg}`);
      throw new Error(`join failed: ${msg}`);
    }
    const j = HostJoinResponse.parse(body);
    const c: Credential = { host_id: j.host_id, host_name: j.host_name, credential: j.credential, control_url: this.o.controlUrl };
    this.store.write(c);
    this.log('info', 'joined control', { host_id: c.host_id, host_name: c.host_name });
    this.cred = c;
    this.joinedNow = true;
    return c;
  }

  /** Set once this process exchanged a join token: a credential control rejects then is a real error. */
  private joinedNow = false;

  private joinToken(): string | null {
    if (this.o.joinToken) return this.o.joinToken;
    if (!this.o.joinTokenFile || !existsSync(this.o.joinTokenFile)) return null;
    return readFileSync(this.o.joinTokenFile, 'utf8').trim() || null;
  }

  /**
   * Control doesn't know the stored credential (its data was reset) but a join token is at hand (compose bootstrap
   * enrolled this host again): forget the credential and join with the token on the next connect.
   */
  private forgetCredentialForRejoin(): boolean {
    if (this.joinedNow || !this.joinToken()) return false;
    this.store.forget();
    this.cred = null;
    this.log('warn', 'control does not know the stored host credential; joining again with the join token');
    return true;
  }

  // ------------------------------------------------------------------------------------------- connection

  /**
   * Connect once and serve until the socket closes. Resolves on close: running handlers (a pull, a stop) outlive the socket.
   * Throws FatalError for close codes that mean "stop" (revoked, bad credential).
   */
  async connect(): Promise<number> {
    const cred = await this.credential();
    const url = `${this.o.controlUrl.replace(/\/$/, '').replace(/^http/, 'ws')}${HOST_WS_PATH}`;
    const open = this.o.openSocket ?? defaultOpenSocket;
    if (this.stopped) return CloseCode.normal;
    const ws = open(url, { authorization: `Bearer ${cred.credential}` });
    this.socket = ws;
    const code = await new Promise<number>((resolve) => {
      ws.on('open', () => {
        this.live = ws;
        this.lastHeard = this.clock();
        this.enqueue(() => this.hello());
      });
      ws.on('message', (d) => {
        this.lastHeard = this.clock();
        this.dispatch(d.toString());
      });
      ws.on('pong', () => {
        this.lastHeard = this.clock();
        if (this.exits.ponged()) void this.sendStatus().catch(() => {}); // remove what control now has
      });
      ws.on('error', (e) => this.log('warn', 'socket error', { error: e.message }));
      ws.on('close', (c, reason) => {
        if (this.live === ws) this.live = null;
        this.exits.closed();
        this.log('info', 'disconnected from control', { code: c, reason: reason.toString() });
        resolve(c);
      });
    });
    this.live = null;
    this.socket = null;
    if (code === CloseCode.revoked)
      throw new FatalError('this host was revoked in the dashboard. Remove the container; add the host again to re-enroll.');
    if (code === CloseCode.badToken && this.forgetCredentialForRejoin()) return code;
    if (code === CloseCode.badToken)
      throw new FatalError('control does not know this host credential. Delete the roverqa-host volume and enroll again.');
    if (code === CloseCode.versionUnsupported)
      throw new FatalError('control does not support this supervisor version. Update the roverqa/host image.');
    return code;
  }

  private socket: HostSocket | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;

  /**
   * Stop serving (SIGTERM, SIGINT): close the control socket with a normal close and end run(). Agent containers keep
   * running; the next supervisor picks them up after its welcome.
   */
  stop(): void {
    this.stopped = true;
    this.socket?.close(CloseCode.normal, 'supervisor stopping');
    this.wake?.();
  }

  /** Wait `ms`, or less if stop() is called. */
  private async pause(ms: number): Promise<void> {
    if (this.stopped) return;
    let timer: NodeJS.Timeout | undefined;
    const sleep =
      this.o.sleep?.(ms) ??
      new Promise<void>((r) => {
        timer = setTimeout(r, ms);
      });
    const woken = new Promise<void>((r) => {
      this.wake = r;
    });
    try {
      await Promise.race([sleep, woken]);
    } finally {
      clearTimeout(timer);
      this.wake = null;
    }
  }

  /**
   * run(), for the CLI: 0 after stop() or self-update. After a fatal error, log it and wait FATAL_WAIT_MS before
   * returning 1, so `--restart unless-stopped` doesn't crash-loop; stop() during the wait returns 0.
   */
  async serve(): Promise<0 | 1> {
    try {
      await this.run();
      return 0;
    } catch (e) {
      this.log('error', errorMessage(e));
      if (e instanceof FatalError) await this.pause(FATAL_WAIT_MS);
      return this.stopped ? 0 : 1;
    }
  }

  /** Reconnect forever with backoff (1 s → 30 s). Returns on stop() and after self-update; throws on a fatal error. */
  async run(timers = { status: true }): Promise<void> {
    let delay = 1000;
    // Status doubles as the heartbeat: every heartbeat_interval_ms control asked for in welcome.
    let status: NodeJS.Timeout | null = null;
    const schedule = () => {
      status = setTimeout(() => {
        this.heartbeat();
        schedule();
      }, this.config?.heartbeat_interval_ms ?? 15_000);
      status.unref();
    };
    if (timers.status) schedule();
    try {
      await this.cleanupOldSelf();
      while (!this.stopped) {
        const started = this.clock();
        try {
          await this.connect();
        } catch (e) {
          if (e instanceof FatalError) throw e;
          this.log('warn', 'connection failed', { error: errorMessage(e) });
        }
        if (this.replaced || this.stopped) return;
        if (this.clock() - started > 60_000) delay = 1000;
        await this.pause(delay);
        delay = Math.min(30_000, delay * 2);
      }
    } finally {
      if (status) clearTimeout(status);
    }
  }

  /** Run after everything enqueued before; never rejects. */
  private enqueue(fn: () => Promise<void> | void): Promise<void> {
    this.queue = this.queue.then(fn).catch((e) => this.log('error', 'handler failed', { error: errorMessage(e) }));
    return this.queue;
  }

  /** The current connection's welcome (orphan cleanup): job frames wait for it. Never rejects. */
  private welcomed: Promise<void> = Promise.resolve();
  /** Per job: the last start or stop for it. Frames for one job run in order; different jobs run side by side. */
  private jobChains = new Map<string, Promise<void>>();
  /** Jobs with a stop in progress: another agents.stop for them joins it. */
  private stopping = new Set<string>();

  private forJobs(jobIds: string[], fn: () => Promise<void>): void {
    const before = [this.welcomed, ...jobIds.map((j) => this.jobChains.get(j))];
    const keys = jobIds.length ? jobIds : [`host-work-${++this.seq}`]; // doctor, update: tracked for idle() too
    const p: Promise<void> = Promise.all(before)
      .then(fn)
      .catch((e) => this.log('error', 'handler failed', { error: errorMessage(e) }))
      .finally(() => {
        for (const j of keys) if (this.jobChains.get(j) === p) this.jobChains.delete(j);
      });
    for (const j of keys) this.jobChains.set(j, p);
  }

  /**
   * Control frames: agents.start and agents.stop are ordered per job (after the welcome); a slow pull or stop of one
   * job doesn't hold another. Everything else runs in order on one queue.
   */
  private dispatch(raw: string): void {
    let msg: HostControlMessage;
    try {
      msg = HostControlMessage.parse(JSON.parse(raw));
    } catch (e) {
      this.log('error', 'invalid frame from control', { error: errorMessage(e) });
      return;
    }
    const received = Date.now();
    switch (msg.type) {
      case 'agents.start': {
        const p = msg.payload;
        this.forJobs(
          p.agents.map((a) => a.job_id),
          () => this.startAgents(p, received),
        );
        return;
      }
      case 'agents.stop': {
        const jobs = msg.payload.job_ids.filter((j) => !this.stopping.has(j));
        if (jobs.length === 0) return;
        const grace = boundedMs(msg.payload.grace_ms, 0, MAX_STOP_GRACE_MS);
        for (const j of jobs) this.stopping.add(j);
        this.forJobs(jobs, async () => {
          try {
            await this.stopAgents(jobs, grace);
          } finally {
            for (const j of jobs) this.stopping.delete(j);
          }
          await this.sendStatus();
        });
        return;
      }
      case 'host.welcome':
        this.welcomed = this.enqueue(() => this.onFrame(msg));
        return;
      case 'doctor.run':
      case 'host.update': // host work: a pull must not hold the welcome or a config change
        this.forJobs([], () => this.onFrame(msg));
        return;
      default:
        this.enqueue(() => this.onFrame(msg));
    }
  }

  /**
   * The periodic host.status (it doubles as the heartbeat). It does not wait behind the frame handlers (an image pull,
   * `docker stop` waiting out its grace, a doctor run): control drops a host after a few missed heartbeats.
   */
  heartbeat(): void {
    const ws = this.live;
    if (ws) {
      // Control answers every ping. Silence for as long as control itself allows (a hard power-off, a partition
      // without a reset) means a half-open connection: drop it now rather than after the kernel's TCP timeout.
      const limit = MISSED_HEARTBEATS_OFFLINE * (this.config?.heartbeat_interval_ms ?? 15_000);
      if (this.clock() - this.lastHeard > limit) {
        this.log('warn', 'control has not answered for a while; reconnecting', { silent_ms: this.clock() - this.lastHeard });
        this.live = null;
        ws.terminate();
        return;
      }
      this.exits.pinged(this.seq);
      ws.ping();
    }
    void this.sendStatus().catch((e) => this.log('warn', 'status failed', { error: errorMessage(e) }));
  }

  /** Wait until every queued frame handler, job or host work and status send finished (tests). */
  async idle(): Promise<void> {
    for (;;) {
      const q = this.queue;
      await q;
      await Promise.all(this.jobChains.values());
      await this.statusRun?.catch(() => {});
      await this.statusNext?.catch(() => {});
      if (q === this.queue && this.jobChains.size === 0 && !this.statusRun && !this.statusNext) return;
    }
  }

  /**
   * Hands a frame to the open socket. False when it was not sent: no socket (closed, or not open yet), or a frame that
   * breaks the protocol (never sent: control would close the socket on it). Handed over is not received (exits.ts).
   */
  private send<T extends HostMessage['type']>(type: T, payload: HostPayload<T>): boolean {
    const ws = this.live;
    if (!ws) return false;
    const now = this.now();
    let frame: HostMessage;
    try {
      frame = hostFrame(type, payload, `${now.getTime()}-${++this.seq}`, now);
    } catch (e) {
      // A frame that breaks the protocol is a bug here: control would close the socket on it. Drop it (sending it
      // again would not help) and say so locally; not through log(), which sends a frame itself.
      this.o.log?.('error', `${type} frame not sent: it does not match the host protocol`, { error: String(e) });
      return false;
    }
    ws.send(JSON.stringify(frame));
    return true;
  }

  private async hello(): Promise<void> {
    const { resources, docker, containers } = await this.snapshot();
    const info = docker.reachable ? await this.o.docker.info().catch(() => null) : null;
    // An exit not reported yet is listed as exited (with its code): control reconciles it. The frame follows the
    // welcome.
    this.send('host.hello', {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: this.cred!.host_id,
      supervisor_version: this.o.version,
      platform: 'docker',
      hostname: info?.Name ?? 'unknown',
      resources,
      docker,
      containers: this.unreported(containers),
    });
  }

  private async onFrame(msg: HostControlMessage): Promise<void> {
    switch (msg.type) {
      case 'host.welcome':
        this.config = withBoundedHeartbeat(msg.payload.config);
        this.log('info', 'connected to control', { host_id: msg.payload.host_id, max_agents: this.config.max_agents });
        await this.gc(msg.payload.keep_job_ids);
        await this.sendStatus();
        return;
      case 'host.reject':
        this.log('error', `control rejected this host: ${msg.payload.message}`, { code: msg.payload.code });
        return;
      case 'host.config':
        this.config = withBoundedHeartbeat(msg.payload.config);
        return;
      case 'agents.start':
      case 'agents.stop':
        return; // dispatch() runs these per job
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
      return { reachable: false, version: null, image_present: null, error: errorMessage(e) };
    }
  }

  private resources(): HostResources {
    return this.o.resources?.() ?? measureResources(this.stateDir, this.now());
  }

  /**
   * Resources, docker state and the agent containers, read only: no frames, no removes. A container Docker can't
   * inspect is still listed (without an exit code): one bad container never costs the whole status.
   */
  private async snapshot(): Promise<Snapshot> {
    let docker = await this.dockerState(this.config?.agent_image ?? null);
    const containers: AgentContainer[] = [];
    const exited: Snapshot['exited'] = [];
    if (docker.reachable) {
      let list: ContainerSummary[] = [];
      try {
        list = await this.agentContainers();
      } catch (e) {
        docker = { ...docker, reachable: false, error: errorMessage(e) };
      }
      for (const c of list) {
        // A label that is not a job id (not set by this supervisor) would make every status break the protocol.
        const jobId = id('job').safeParse(c.Labels[HOST_CONTAINER_LABELS.job]).data ?? null;
        const state = (STATES.has(c.State as AgentContainer['state']) ? c.State : 'dead') as AgentContainer['state'];
        let exitCode: number | null = null;
        if (state === 'exited' || state === 'dead') {
          let detail: string | null;
          try {
            const i = await this.o.docker.inspect(c.Id);
            exitCode = i?.State.ExitCode ?? null;
            detail = i ? (i.State.OOMKilled ? 'out of memory' : i.State.Error || null) : 'the container disappeared';
          } catch (e) {
            detail = `exit code unknown: ${errorMessage(e)}`;
          }
          if (jobId) exited.push({ job_id: jobId, container_id: c.Id, exit_code: exitCode, detail });
        }
        containers.push({ container_id: c.Id, job_id: jobId, image: c.Image, state, exit_code: exitCode });
      }
    }
    return { resources: this.resources(), docker, containers, exited };
  }

  /** Exits of job containers, by container id, until control has them and the container is removed. */
  private exits = new ExitLedger();

  /** Containers whose exit control has, or is being sent, are no longer listed. */
  private unreported(containers: AgentContainer[]): AgentContainer[] {
    return containers.filter((c) => !this.exits.reported(c.container_id));
  }

  private statusRun: Promise<void> | null = null;
  private statusNext: Promise<void> | null = null;

  /**
   * Send host.status (and agent.exited for each exit not sent yet). One at a time: a request while one runs is
   * served by one more run after it, shared by every request in the meantime.
   */
  sendStatus(): Promise<void> {
    if (!this.statusRun) {
      this.statusRun = this.statusOnce().finally(() => {
        this.statusRun = null;
      });
      return this.statusRun;
    }
    this.statusNext ??= this.statusRun
      .catch(() => {})
      .then(() => {
        this.statusNext = null;
        return this.sendStatus();
      });
    return this.statusNext;
  }

  private async statusOnce(): Promise<void> {
    if (!this.live || !this.config) return;
    const snap = await this.snapshot();
    for (const e of snap.exited) {
      if (this.exits.has(e.container_id)) continue;
      // Read before the container goes: the agent's last lines are the only record of why it ended (OBS-01).
      const output = await this.lastOutput(e.container_id);
      this.exits.add({ ...e, output });
    }
    for (const e of this.exits.unsent()) {
      if (!this.send('agent.exited', e)) {
        if (!this.live) return; // sent after the reconnect
        continue; // a frame that breaks the protocol: the container stays
      }
      this.exits.sent(e.container_id, this.seq);
      this.log('info', 'agent container exited', { job_id: e.job_id, exit_code: e.exit_code });
    }
    if (!this.send('host.status', { resources: snap.resources, docker: snap.docker, containers: this.unreported(snap.containers) })) return;
    // Remove only what control confirmed. A container Docker can't remove now is retried with the next status.
    await this.exits.removeConfirmed(
      (cid) => this.o.docker.remove(cid),
      (e, err) =>
        this.log('warn', 'could not remove an exited agent container; retrying with every status', {
          job_id: e.job_id,
          container_id: e.container_id.slice(0, 12),
          error: errorMessage(err),
        }),
    );
  }

  /** The last lines an exited container printed, at most AGENT_OUTPUT_MAX_CHARS; null when none or unreadable. */
  private async lastOutput(containerId: string): Promise<string | null> {
    try {
      const out = (await this.o.docker.logs(containerId, { tail: AGENT_OUTPUT_TAIL_LINES })).trimEnd();
      if (!out) return null;
      return out.length > AGENT_OUTPUT_MAX_CHARS ? out.slice(-AGENT_OUTPUT_MAX_CHARS) : out;
    } catch (e) {
      this.log('warn', 'could not read the output of an exited agent container', {
        container_id: containerId.slice(0, 12),
        error: errorMessage(e),
      });
      return null;
    }
  }

  /** After welcome: remove agent containers of jobs control no longer expects (orphans of a crash or restart). */
  private async gc(keep: string[]): Promise<void> {
    const keepSet = new Set(keep);
    const docker = await this.dockerState(null);
    if (!docker.reachable) return;
    for (const c of await this.agentContainers()) {
      const job = c.Labels[HOST_CONTAINER_LABELS.job];
      if (job && keepSet.has(job)) {
        this.watchExit(c.Id, job); // started before this connection (or before a supervisor restart)
        continue;
      }
      await this.removeOrphan(c.Id, job ?? null);
    }
    for (const c of await this.o.docker.list({
      label: [`${HOST_CONTAINER_LABELS.kind}=doctor`, `${HOST_CONTAINER_LABELS.host}=${this.cred!.host_id}`],
    })) {
      await this.removeOrphan(c.Id, null);
    }
  }

  /** One container that can't be removed doesn't keep the others (or the status after welcome) from happening. */
  private async removeOrphan(id: string, job: string | null): Promise<void> {
    try {
      await this.o.docker.remove(id);
      this.log('info', 'removed orphan agent container', { container_id: id.slice(0, 12), job_id: job });
    } catch (e) {
      this.log('warn', 'could not remove orphan container', { container_id: id.slice(0, 12), error: errorMessage(e) });
    }
  }

  // ------------------------------------------------------------------------------------------- agents

  private pulling = new Map<string, Promise<void>>();

  /** Pull an image (`missingOnly`: if it isn't here), one at a time. Past the deadline it rejects; the pull goes on. */
  private async pull(image: string, missingOnly: boolean, deadlineMs = this.o.startDeadlineMs ?? START_DEADLINE_MS) {
    if (missingOnly && (await this.o.docker.imageExists(image))) return;
    let p = this.pulling.get(image);
    if (!p) {
      this.log('info', 'pulling image', { image });
      p = this.o.docker.pull(image).finally(() => this.pulling.delete(image));
      this.pulling.set(image, p);
    }
    const s = Math.round((this.o.startDeadlineMs ?? START_DEADLINE_MS) / 1000);
    await withDeadline(p, deadlineMs, `still being pulled after ${s} s; the pull goes on, and the next try uses it`);
  }

  private network: Promise<string | null> | null = null;

  /** The agent containers' network: as configured, or with `self` the first network of this supervisor's container. */
  agentNetwork(): Promise<string | null> {
    const want = this.o.agentNetwork ?? null;
    if (want !== 'self') return Promise.resolve(want);
    this.network ??= (async () => {
      const self = this.o.selfContainerId ? await this.o.docker.inspect(this.o.selfContainerId) : null;
      const name = Object.keys(self?.NetworkSettings?.Networks ?? {})[0] ?? null;
      if (!name) throw new Error('ROVERQA_AGENT_NETWORK=self, but the supervisor does not run in a container it can see');
      this.log('info', 'agent containers join the supervisor network', { network: name });
      return name;
    })().catch((e: unknown) => {
      this.network = null; // try again on the next start
      throw e;
    });
    return this.network;
  }

  private agentSpec(image: string, a: AgentLaunch, network: string | null) {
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
      HostConfig: this.agentHostConfig(network),
    };
  }

  /** HostConfig of agent containers; the doctor's throwaway container uses it too. */
  private agentHostConfig(network: string | null): Record<string, unknown> {
    return {
      // tini as PID 1: reaps Chromium's and the app's child processes and forwards SIGTERM on agents.stop.
      Init: true,
      ShmSize: (this.o.agentShmMb ?? 1024) * 1048576,
      ...(network ? { NetworkMode: network } : {}),
    };
  }

  private async startAgents(p: Payload<'agents.start'>, received: number): Promise<void> {
    const results: { job_id: string; container_id: string | null; error: string | null }[] = [];
    let imageError: string | null = null;
    let network: string | null = null;
    try {
      await this.pull(p.image, true, (this.o.startDeadlineMs ?? START_DEADLINE_MS) - (Date.now() - received));
    } catch (e) {
      imageError = `image ${p.image}: ${errorMessage(e)}`;
    }
    try {
      network = await this.agentNetwork();
    } catch (e) {
      imageError ??= errorMessage(e);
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
        id = await this.o.docker.create(name, this.agentSpec(p.image, a, network));
        await this.o.docker.start(id);
        this.watchExit(id, a.job_id);
        results.push({ job_id: a.job_id, container_id: id, error: null });
        this.log('info', 'agent container started', { job_id: a.job_id, container_id: id.slice(0, 12) });
      } catch (e) {
        if (id) await this.o.docker.remove(id).catch(() => {});
        results.push({ job_id: a.job_id, container_id: null, error: errorMessage(e) });
        this.log('warn', 'agent container did not start', { job_id: a.job_id, error: errorMessage(e) });
      }
    }
    this.send('agents.started', { request_id: p.request_id, results });
  }

  private watching = new Set<string>();

  /**
   * Report a job container's exit as soon as it happens (agent.exited, then removed), not at the next heartbeat: the
   * slot frees up and the next queued job starts right away. The heartbeat still catches anything this misses.
   */
  private watchExit(id: string, jobId: string): void {
    if (this.watching.has(id)) return;
    this.watching.add(id);
    void (async () => {
      for (;;) {
        try {
          await this.o.docker.wait(id);
          break;
        } catch (e) {
          // Requests time out (docker.ts); a container that still runs is simply waited on again.
          // Any other failure: leave it to the heartbeat.
          const c = await this.o.docker.inspect(id).catch(() => null);
          if (!c?.State.Running || e instanceof DockerError) break;
        }
      }
      this.watching.delete(id);
      this.log('debug', 'agent container ended', { job_id: jobId, container_id: id.slice(0, 12) });
      this.heartbeat();
    })();
  }

  private async stopAgents(jobIds: string[], graceMs: number): Promise<void> {
    const wanted = new Set(jobIds);
    const mine = (await this.agentContainers()).filter((c) => wanted.has(c.Labels[HOST_CONTAINER_LABELS.job] ?? ''));
    await Promise.all(mine.map((c) => this.stopContainer(c.Id, c.Labels[HOST_CONTAINER_LABELS.job]!, graceMs)));
  }

  /** `docker stop`, bounded: a stop that fails or doesn't return in grace + slack is followed by `docker kill`. */
  private async stopContainer(id: string, job: string, graceMs: number): Promise<void> {
    const slack = this.o.stopSlackMs ?? STOP_SLACK_MS;
    try {
      await withDeadline(this.o.docker.stop(id, graceMs), graceMs + slack, `docker stop did not return within ${graceMs + slack} ms`);
    } catch (e) {
      this.log('warn', 'agent container did not stop; killing it', { job_id: job, error: errorMessage(e) });
      try {
        await this.o.docker.kill(id);
      } catch (k) {
        // The next agents.stop (control repeats it while the slot is stopping) tries again.
        this.log('warn', 'agent container could not be killed', { job_id: job, error: errorMessage(k) });
        return;
      }
    }
    try {
      await this.o.docker.remove(id);
      this.log('info', 'agent container stopped', { job_id: job });
    } catch (e) {
      // It has stopped: the status reports its exit and retries the removal.
      this.log('warn', 'stopped agent container could not be removed', { job_id: job, error: errorMessage(e) });
    }
  }

  // ------------------------------------------------------------------------------------------- doctor & update

  private async doctor(p: Payload<'doctor.run'>): Promise<void> {
    const network = await this.agentNetwork().catch((e: unknown) => {
      this.log('warn', 'agent network unknown', { error: errorMessage(e) });
      return null;
    });
    const report = await runHostDoctor(
      {
        docker: this.o.docker,
        hostId: this.cred!.host_id,
        agentControlUrl: this.o.agentControlUrl ?? this.o.controlUrl,
        hostConfig: this.agentHostConfig(network),
        diskFreeMb: () => this.resources().disk_free_mb,
        now: () => this.now(),
        ensureImage: (image) => this.pull(image, true),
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
      if (p.agent_image) await this.pull(p.agent_image, false);
      if (!p.supervisor_image) {
        result('done', p.agent_image ? `pulled ${p.agent_image}` : null);
        await this.sendStatus();
        return;
      }
      await this.replaceSelf(p.supervisor_image, () => result('restarting', `starting ${p.supervisor_image}`));
    } catch (e) {
      result('failed', errorMessage(e));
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
    // The new container gets this one's Docker socket and credential: only a newer version of the same image may
    // take over, never an image control names freely (that would be root on this machine for whoever runs control).
    const own = self.Config.Image ? imageRepository(self.Config.Image) : null;
    if (!own || imageRepository(image) !== own)
      throw new Error(
        `refusing to replace the supervisor with ${image}: only ${own ?? 'its own image'} tags are allowed; update it by hand`,
      );
    await this.pull(image, false);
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
      this.log('warn', 'could not clean up the previous supervisor', { error: errorMessage(e) });
    }
  }
}

function defaultOpenSocket(url: string, headers: Record<string, string>): HostSocket {
  return new WebSocket(url, { headers }) as unknown as HostSocket;
}
