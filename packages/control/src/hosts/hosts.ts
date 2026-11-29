// Agent hosts: enrollment (join token → host credential), the hosts view, and placing queued jobs on docker hosts.
//
//   dashboard "Add host" → host row (pending) + single-use join token (60 min) + copy-paste command
//   supervisor POST /host/join {join_token} → host credential (hash stored) → WebSocket /host/ws
//   queued job + free slot → pre-registered agent + per-job agent token → agents.start → container → agent hello
//   job ends → slot `stopping` → container exits → token revoked, slot gone
//
// Capacity counts every slot (`starting`, `running`, and `stopping` until its container is gone). A host takes jobs only when it is connected, healthy (docker
// reachable, image present, doctor not failing), not draining and below max_agents.
import { randomBytes } from 'node:crypto';
import {
  type AgentContainer,
  type CreateHostRequest,
  type DoctorCheck,
  type Host,
  type HostControlMessage,
  type HostDocker,
  type HostDoctorReport,
  type HostEnrollment,
  type HostJoinRequest,
  type HostJoinResponse,
  type HostMessage,
  type HostRuntimeConfig,
  type HostSlot,
  imageRepository,
  JOIN_TOKEN_TTL_MS,
  type Job,
  type Logger,
  type LogLevel,
  MANUAL_HOST_ID,
  type UpdateHostRequest,
} from '@roverqa/shared';
import type { z } from 'zod';
import type { Auth } from '../auth.js';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { Runs } from '../runs/runs.js';
import type { RawStore } from '../store/raw.js';
import { all, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { badRequest, ControlError, conflict, notFound } from '../util/errors.js';
import { newId, sha256Hex, ulid } from '../util/ids.js';
import { wired } from '../util/wired.js';
import type { AgentRejection } from '../ws/hub.js';
import { DEFAULT_SUPERVISOR_IMAGE, enrollCommand } from './command.js';

type HostControlType = HostControlMessage['type'];
type HostControlPayload<T extends HostControlType> = Extract<HostControlMessage, { type: T }>['payload'];
type HelloPayload = Extract<HostMessage, { type: 'host.hello' }>['payload'];
type StatusPayload = Extract<HostMessage, { type: 'host.status' }>['payload'];
type UpdateResult = Extract<HostMessage, { type: 'update.result' }>['payload'];

/** What the hosts service needs from the supervisor socket hub. */
export interface HostLink {
  isConnected(hostId: string): boolean;
  send<T extends HostControlType>(hostId: string, type: T, payload: HostControlPayload<T>): boolean;
  /** Close the host's connection with 4005 revoked. */
  disconnect(hostId: string): void;
}

/** What the hosts service needs from the agent hub. */
export interface AgentTokenLink {
  disconnectToken(tokenId: string): void;
  /** Why control last refused this agent token, if it did (AgentHub.lastReject). */
  lastReject?(tokenId: string): AgentRejection | null;
}

/** What to do about a refused agent connection, by its reject code. */
const REJECT_FIX: Record<AgentRejection['code'], string> = {
  version_unsupported:
    "the agent image is older or newer than control: rebuild your agent image FROM the roverqa/agent tag that matches control's version and set it in the host menu",
  bad_token: "control refused the per-job agent token: check that the host's clock and control's agree, then start the job again",
  revoked: 'the per-job agent token was revoked (the job was stopped or the host revoked)',
  protocol_error: 'the agent connected but did not complete its hello: check the agent image (run doctor from the host menu)',
};

export interface HostsDeps {
  db: Db;
  clock: Clock;
  auth: Auth;
  store: RawStore;
  runs: Runs;
  /** URL agents and supervisors dial (control's public URL). */
  publicUrl: () => string;
  heartbeatMs: () => number;
  stopGraceMs: () => number;
  supervisorImage?: string;
  /** Live feed: `host.updated` whenever a host's view changes (containers, status, settings). */
  bus?: EventBus;
  log?: Logger;
  /** Replaces stored secret values in text an agent printed before it goes into a job's outcome. */
  redact?: (text: string) => string;
}

/**
 * A slot whose container never showed up, or whose container runs but whose agent never connected to control, is
 * given up after this long.
 */
export const START_TIMEOUT_MS = 3 * 60_000;
/**
 * While a host reports Docker unreachable (a daemon restart, an upgrade), its empty container list means "unknown":
 * its slots are left alone for this long, then its jobs fail with that reason.
 */
export const DOCKER_DOWN_GRACE_MS = 2 * START_TIMEOUT_MS;
/** A failed container start keeps the host out of scheduling this long (so jobs don't loop on a broken host). */
export const START_ERROR_HOLD_MS = 5 * 60_000;
/**
 * A host with no frame for this long (counted from control's start at the earliest) has lost its agents: their
 * running jobs go back to the queue. It covers the offline threshold (3 missed 15 s heartbeats) plus a grace period
 * for a reboot or a network blip.
 */
export const HOST_LOST_MS = 3 * 60_000;
/** Extra time a finished job's container gets to exit on its own before the supervisor is told to stop it. */
const EXIT_SLACK_MS = 30_000;

const parse = <T>(s: string | null): T | null => (s ? (JSON.parse(s) as T) : null);
type Problem = NonNullable<Host['problem']>;

interface SlotRow {
  job_id: string;
  host_id: string;
  agent_id: string;
  token_id: string;
  container_id: string | null;
  state: 'starting' | 'running' | 'stopping';
  created_at: string;
  ended_at: string | null;
}

/** Hosts methods after which a host's view may have changed (see announce()). */
const MUTATIONS = [
  'create',
  'newJoinToken',
  'join',
  'update',
  'requestUpdate',
  'revoke',
  'remove',
  'onHello',
  'onStatus',
  'onDisconnected',
  'onAgentsStarted',
  'onAgentExited',
  'onDoctorResult',
  'onUpdateResult',
  'place',
  'release',
  'tick',
] as const satisfies readonly (keyof Hosts)[];

export class Hosts {
  link: HostLink | null = null;
  agents: AgentTokenLink | null = null;
  private startErrors = new Map<string, { message: string; at: number }>();
  private doctorRequests = new Map<string, string>();
  private updateRequests = new Map<string, string>();
  /** Last view sent as host.updated per host, without the fields every heartbeat changes. */
  private announced = new Map<string, string>();

  /** When this control started: hosts get HOST_LOST_MS from here to reconnect after a restart. */
  private readonly startedAt: number;

  constructor(private d: HostsDeps) {
    this.startedAt = d.clock.now().getTime();
    // Everything that can change a host's view ends with announce() (host.updated for what changed), on every path.
    const self = this as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of MUTATIONS) {
      const fn = self[name]!.bind(this);
      self[name] = (...args: unknown[]) => {
        try {
          return fn(...args);
        } finally {
          this.announce();
        }
      };
    }
  }

  private now() {
    return this.d.clock.now().toISOString();
  }
  private ms() {
    return this.d.clock.now().getTime();
  }
  private log(level: LogLevel, msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(level, msg, extra);
  }
  private row(hostId: string): RowOf<'hosts'> {
    const r = one<RowOf<'hosts'>>(this.d.db, 'SELECT * FROM hosts WHERE id = ?', hostId);
    if (!r) throw notFound('host', hostId);
    return r;
  }
  private slots(hostId: string, states: SlotRow['state'][] = ['starting', 'running', 'stopping']): SlotRow[] {
    return all<SlotRow>(
      this.d.db,
      `SELECT * FROM host_slots WHERE host_id = ? AND state IN (${states.map(() => '?').join(',')}) ORDER BY created_at, job_id`,
      hostId,
      ...states,
    );
  }
  private connected(hostId: string) {
    return this.link?.isConnected(hostId) ?? false;
  }

  // ------------------------------------------------------------------------------------------- view

  private problem(r: RowOf<'hosts'>, connected: boolean): Problem | null {
    if (r.revoked_at) return { message: 'the host credential was revoked', fix: 'Remove the host, then add it again.' };
    if (!r.enrolled_at) {
      return r.join_expires_at && Date.parse(r.join_expires_at) <= this.ms()
        ? { message: 'the join token expired', fix: 'Create a new join token from the host menu and run the new command.' }
        : { message: 'waiting for the host to connect with its join token', fix: 'Run the command from "Add host" on the machine.' };
    }
    if (!connected) {
      return { message: 'the supervisor is not connected', fix: 'On the host, check `docker ps` and `docker logs roverqa-host`.' };
    }
    if (r.platform !== 'docker') return { message: `${r.platform} hosts are not supported yet`, fix: null };
    const docker = parse<HostDocker>(r.docker_json);
    if (docker && !docker.reachable) {
      return {
        message: `Docker is not reachable${docker.error ? `: ${docker.error}` : ''}`,
        fix: 'Start the supervisor with `-v /var/run/docker.sock:/var/run/docker.sock` and check that Docker runs.',
      };
    }
    if (!r.agent_image) {
      return { message: 'no agent image is set', fix: 'Set the agent image (your image built FROM roverqa/agent) in the host menu.' };
    }
    if (docker?.image_present === false) {
      return {
        message: `agent image ${r.agent_image} is not on this host`,
        fix: 'Push the image to a registry this host can pull from, or `docker pull` / `docker load` it on the host.',
      };
    }
    const doctor = parse<HostDoctorReport>(r.doctor_json);
    const failed = doctor?.checks.find((c) => c.status === 'fail');
    if (failed) return { message: `${failed.check}: ${failed.detail}`, fix: failed.fix };
    const err = this.startErrors.get(r.id);
    if (err && this.ms() - err.at < START_ERROR_HOLD_MS) {
      return {
        message: `an agent container did not start: ${err.message}`,
        fix: 'Run doctor from the host menu and check the agent image.',
      };
    }
    return null;
  }

  private view(r: RowOf<'hosts'>): Host {
    const connected = this.connected(r.id);
    const problem = this.problem(r, connected);
    const active = this.slots(r.id, ['starting', 'running']);
    const status: Host['status'] = r.revoked_at
      ? 'revoked'
      : !r.enrolled_at
        ? 'pending'
        : !connected
          ? 'offline'
          : problem
            ? 'degraded'
            : 'online';
    return {
      id: r.id,
      name: r.name,
      platform: r.platform as Host['platform'],
      status,
      max_agents: r.max_agents,
      agents_running: active.length,
      agent_ids: active.map((s) => s.agent_id),
      slots: this.slots(r.id).flatMap((s) => this.slotView(s) ?? []),
      draining: r.draining === 1,
      agent_image: r.agent_image,
      version: r.version,
      hostname: r.hostname,
      last_seen_at: r.last_seen_at,
      resources: parse(r.resources_json),
      docker: parse(r.docker_json),
      doctor: parse(r.doctor_json),
      problem,
      update: parse(r.update_json),
      created_at: r.created_at,
      enrolled_at: r.enrolled_at,
      revoked_at: r.revoked_at,
    };
  }

  private slotView(s: SlotRow): HostSlot | null {
    if (!one(this.d.db, 'SELECT 1 FROM jobs WHERE id = ?', s.job_id)) return null;
    const j = this.d.store.job(s.job_id);
    const title = j.finding_id ? one<{ title: string }>(this.d.db, 'SELECT title FROM findings WHERE id = ?', j.finding_id)?.title : null;
    const label = j.kind === 'repro' ? `Verify: ${title ?? 'a finding'}` : j.mode?.kind === 'mission' ? j.mode.goal : 'Discovery';
    return {
      job_id: s.job_id,
      agent_id: s.agent_id,
      state: s.state,
      container_id: s.container_id,
      started_at: s.created_at,
      project_id: j.project_id,
      run_id: j.run_id,
      kind: j.kind,
      persona_id: j.persona_id,
      finding_id: j.finding_id,
      label,
    };
  }

  /**
   * Send host.updated for every host whose view changed since the last one sent. Heartbeat-only fields (last seen,
   * resources) don't count, so an idle host stays quiet. Called after everything that can change a host.
   */
  private announce(): void {
    if (!this.d.bus) return;
    for (const r of all<RowOf<'hosts'>>(this.d.db, 'SELECT * FROM hosts ORDER BY created_at, id')) {
      const host = this.view(r);
      const { last_seen_at: _seen, resources: _res, ...rest } = host;
      const key = JSON.stringify(rest);
      if (this.announced.get(host.id) === key) continue;
      this.announced.set(host.id, key);
      this.d.bus.publish(null, { type: 'host.updated', host });
    }
  }

  /** Agents started by hand (no supervisor), grouped as one pseudo-host. null when there are none. */
  private manualHost(): Host | null {
    const agents = all<RowOf<'agents'>>(this.d.db, 'SELECT * FROM agents WHERE host_id IS NULL ORDER BY created_at, id');
    if (agents.length === 0) return null;
    const online = agents.filter((a) => a.status !== 'offline');
    const seen = agents
      .map((a) => a.last_heartbeat_at)
      .filter((x): x is string => !!x)
      .sort();
    const running = agents.filter((a) => a.current_job_id);
    return {
      id: MANUAL_HOST_ID,
      name: 'manual',
      platform: 'manual',
      status: online.length > 0 ? 'online' : 'offline',
      // One slot per agent started by hand: the connected ones while any is (offline agents take no jobs).
      max_agents: online.length > 0 ? online.length : agents.length,
      agents_running: running.length,
      agent_ids: running.map((a) => a.id),
      slots: running.flatMap((a) => this.manualSlot(a) ?? []),
      draining: false,
      agent_image: null,
      version: null,
      hostname: null,
      last_seen_at: seen.at(-1) ?? null,
      resources: null,
      docker: null,
      doctor: null,
      problem: null,
      update: null,
      created_at: agents[0]!.created_at,
      enrolled_at: agents[0]!.created_at,
      revoked_at: null,
    };
  }

  /** The slot view of a busy agent started by hand (no container; the job's assignment time). */
  private manualSlot(a: RowOf<'agents'>): HostSlot | null {
    const j = one<Pick<RowOf<'jobs'>, 'id' | 'started_at' | 'created_at'>>(
      this.d.db,
      'SELECT id, started_at, created_at FROM jobs WHERE id = ?',
      a.current_job_id,
    );
    if (!j) return null;
    const view = this.slotView({
      job_id: j.id,
      host_id: MANUAL_HOST_ID,
      agent_id: a.id,
      token_id: '',
      container_id: null,
      state: 'running',
      created_at: j.started_at ?? j.created_at,
      ended_at: null,
    });
    return view;
  }

  list(): Host[] {
    const hosts = all<RowOf<'hosts'>>(this.d.db, 'SELECT * FROM hosts ORDER BY created_at, id').map((r) => this.view(r));
    const manual = this.manualHost();
    return manual ? [...hosts, manual] : hosts;
  }

  get(hostId: string): Host {
    if (hostId === MANUAL_HOST_ID) {
      const m = this.manualHost();
      if (!m) throw notFound('host', hostId);
      return m;
    }
    return this.view(this.row(hostId));
  }

  // ------------------------------------------------------------------------------------------- enrollment

  private issueJoinToken(hostId: string): { secret: string; expires_at: string } {
    const secret = `rqj_${randomBytes(24).toString('base64url')}`;
    const expires_at = new Date(this.ms() + JOIN_TOKEN_TTL_MS).toISOString();
    this.d.db.prepare('UPDATE hosts SET join_token_hash = ?, join_expires_at = ? WHERE id = ?').run(sha256Hex(secret), expires_at, hostId);
    return { secret, expires_at };
  }

  private enrollment(hostId: string, token: { secret: string; expires_at: string }): HostEnrollment {
    const host = this.get(hostId);
    if (host.platform === 'manual') throw badRequest('the manual pseudo-host has no join token');
    const image = this.d.supervisorImage ?? DEFAULT_SUPERVISOR_IMAGE;
    return { host, join_token: token, command: enrollCommand(host.platform, this.d.publicUrl(), token.secret, image) };
  }

  create(body: z.output<typeof CreateHostRequest>): HostEnrollment {
    if (body.platform === 'windows-native' && body.max_agents > 1) throw badRequest('windows-native hosts run one agent per machine');
    const id = newId('host', this.ms());
    this.d.db
      .prepare('INSERT INTO hosts (id, name, platform, max_agents, agent_image, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, body.name, body.platform, body.max_agents, body.agent_image, this.now());
    return this.enrollment(id, this.issueJoinToken(id));
  }

  /** A new single-use token for a host that hasn't enrolled yet. The previous one stops working. */
  newJoinToken(hostId: string): HostEnrollment {
    const r = this.row(hostId);
    if (r.revoked_at) throw conflict('the host was revoked; remove it and add it again');
    if (r.enrolled_at) throw conflict('the host is already enrolled');
    return this.enrollment(hostId, this.issueJoinToken(hostId));
  }

  /** Exchange a join token for the host credential. Single use: the token hash is cleared in the same transaction. */
  join(req: HostJoinRequest): HostJoinResponse {
    const r = one<RowOf<'hosts'>>(this.d.db, 'SELECT * FROM hosts WHERE join_token_hash = ?', sha256Hex(req.join_token));
    if (!r) throw new ControlError('unauthorized', 'unknown or already used join token');
    if (!r.join_expires_at || Date.parse(r.join_expires_at) <= this.ms()) {
      throw new ControlError('unauthorized', 'the join token expired; create a new one in the dashboard');
    }
    if (r.revoked_at) throw new ControlError('unauthorized', 'the host was revoked');
    if (r.platform !== req.platform) throw badRequest(`this join token is for a ${r.platform} host, not ${req.platform}`);
    const credential = `rqh_${randomBytes(32).toString('base64url')}`;
    const changed = this.d.db
      .prepare(
        'UPDATE hosts SET join_token_hash = NULL, join_expires_at = NULL, credential_hash = ?, enrolled_at = ?, hostname = ?, version = ? WHERE id = ? AND join_token_hash = ?',
      )
      .run(sha256Hex(credential), this.now(), req.hostname, req.supervisor_version, r.id, sha256Hex(req.join_token)).changes;
    if (changed !== 1) throw new ControlError('unauthorized', 'unknown or already used join token');
    this.log('info', 'host enrolled', { host_id: r.id, hostname: req.hostname });
    return { host_id: r.id, host_name: r.name, credential };
  }

  verifyCredential(secret: string): { status: 'ok'; hostId: string } | { status: 'unknown' | 'revoked' } {
    const r = one<Pick<RowOf<'hosts'>, 'id' | 'revoked_at'>>(
      this.d.db,
      'SELECT id, revoked_at FROM hosts WHERE credential_hash = ?',
      sha256Hex(secret),
    );
    if (!r) return { status: 'unknown' };
    if (r.revoked_at) return { status: 'revoked' };
    return { status: 'ok', hostId: r.id };
  }

  // ------------------------------------------------------------------------------------------- dashboard actions

  runtimeConfig(hostId: string): HostRuntimeConfig {
    const r = this.row(hostId);
    return {
      host_name: r.name,
      max_agents: r.max_agents,
      draining: r.draining === 1,
      agent_image: r.agent_image,
      heartbeat_interval_ms: this.d.heartbeatMs(),
    };
  }

  update(hostId: string, body: z.output<typeof UpdateHostRequest>): Host {
    if (hostId === MANUAL_HOST_ID) throw badRequest('the manual pseudo-host has no settings');
    const r = this.row(hostId);
    if (r.revoked_at) throw conflict('the host was revoked');
    if (r.platform === 'windows-native' && (body.max_agents ?? 0) > 1) throw badRequest('windows-native hosts run one agent per machine');
    const next = {
      name: body.name ?? r.name,
      max_agents: body.max_agents ?? r.max_agents,
      draining: body.draining === undefined ? r.draining : body.draining ? 1 : 0,
      agent_image: body.agent_image === undefined ? r.agent_image : body.agent_image,
    };
    this.d.db
      .prepare('UPDATE hosts SET name = ?, max_agents = ?, draining = ?, agent_image = ? WHERE id = ?')
      .run(next.name, next.max_agents, next.draining, next.agent_image, hostId);
    if (next.agent_image !== r.agent_image) this.startErrors.delete(hostId);
    wired(this.link, 'hosts.link').send(hostId, 'host.config', { config: this.runtimeConfig(hostId) });
    this.d.runs.tick();
    return this.get(hostId);
  }

  requestDoctor(hostId: string): { queued: boolean } {
    const r = this.row(hostId);
    if (!this.connected(hostId)) throw conflict('the host is not connected');
    const request_id = ulid(this.ms());
    this.doctorRequests.set(hostId, request_id);
    return { queued: wired(this.link, 'hosts.link').send(hostId, 'doctor.run', { request_id, image: r.agent_image }) };
  }

  requestUpdate(hostId: string, version: string | null): { queued: boolean } {
    const r = this.row(hostId);
    if (!this.connected(hostId)) throw conflict('the host is not connected');
    const request_id = ulid(this.ms());
    this.updateRequests.set(hostId, request_id);
    const repo = imageRepository(this.d.supervisorImage ?? DEFAULT_SUPERVISOR_IMAGE);
    const update = { requested_at: this.now(), requested_version: version, state: 'requested' as const, detail: null };
    this.d.db.prepare('UPDATE hosts SET update_json = ? WHERE id = ?').run(JSON.stringify(update), hostId);
    const queued = wired(this.link, 'hosts.link').send(hostId, 'host.update', {
      request_id,
      agent_image: r.agent_image,
      supervisor_image: version ? `${repo}:${version}` : null,
    });
    return { queued };
  }

  /** Revoke the credential: closes the host's socket and its agents' sockets; their jobs fail. */
  revoke(hostId: string): Host {
    if (hostId === MANUAL_HOST_ID) throw badRequest('revoke manual agents by revoking their agent tokens');
    const r = this.row(hostId);
    if (!r.revoked_at) {
      this.d.db.prepare('UPDATE hosts SET revoked_at = ?, join_token_hash = NULL WHERE id = ?').run(this.now(), hostId);
      this.link?.disconnect(hostId);
      for (const s of this.slots(hostId)) {
        this.failSlotJob(s, 'the host was revoked');
        this.finalize(s);
      }
      this.log('info', 'host revoked', { host_id: hostId });
    }
    return this.get(hostId);
  }

  remove(hostId: string): void {
    this.revoke(hostId);
    this.d.db.prepare('DELETE FROM hosts WHERE id = ?').run(hostId);
  }

  // ------------------------------------------------------------------------------------------- supervisor events

  private saveStatus(hostId: string, p: StatusPayload): void {
    this.d.db
      .prepare('UPDATE hosts SET last_seen_at = ?, resources_json = ?, docker_json = ? WHERE id = ?')
      .run(this.now(), JSON.stringify(p.resources), JSON.stringify(p.docker), hostId);
  }

  /** host.hello: store state, reconcile containers. Returns what goes into host.welcome. */
  onHello(hostId: string, p: HelloPayload): { config: HostRuntimeConfig; keep_job_ids: string[] } {
    const before = this.row(hostId);
    this.d.db.prepare('UPDATE hosts SET version = ?, hostname = ? WHERE id = ?').run(p.supervisor_version, p.hostname, hostId);
    // A self-update ends with a new supervisor process connecting; the old one can't report `done`, and after
    // `restarting` it never reconnects, so this hello is the new one even when the version string didn't change.
    const upd = parse<NonNullable<Host['update']>>(before.update_json);
    if (upd && upd.state === 'restarting') {
      const detail = before.version !== p.supervisor_version ? `now ${p.supervisor_version}` : `restarted, still ${p.supervisor_version}`;
      const done = { ...upd, state: 'done' as const, detail };
      this.d.db.prepare('UPDATE hosts SET update_json = ? WHERE id = ?').run(JSON.stringify(done), hostId);
    }
    this.saveStatus(hostId, p);
    this.reconcileUnlessDockerDown(hostId, p, false);
    const keep = this.slots(hostId).map((s) => s.job_id);
    return { config: this.runtimeConfig(hostId), keep_job_ids: keep };
  }

  /** After welcome: a doctor report on first connect (the Add host checklist waits for it), then schedule. */
  afterWelcome(hostId: string): void {
    const r = this.row(hostId);
    if (!r.doctor_json) this.requestDoctor(hostId);
    this.d.runs.tick();
  }

  onStatus(hostId: string, p: StatusPayload): void {
    const before = this.view(this.row(hostId)).status;
    this.saveStatus(hostId, p);
    this.reconcileUnlessDockerDown(hostId, p, true);
    if (before !== 'online' && this.view(this.row(hostId)).status === 'online') this.d.runs.tick();
  }

  onDisconnected(hostId: string): void {
    this.log('info', 'host disconnected', { host_id: hostId });
  }

  onAgentsStarted(hostId: string, results: { job_id: string; container_id: string | null; error: string | null }[]): void {
    for (const res of results) {
      const s = one<SlotRow>(this.d.db, 'SELECT * FROM host_slots WHERE job_id = ? AND host_id = ?', res.job_id, hostId);
      if (!s) continue;
      if (res.error || !res.container_id) {
        const message = res.error ?? 'no container id';
        this.startErrors.set(hostId, { message, at: this.ms() });
        this.log('warn', 'agent container did not start', { host_id: hostId, job_id: res.job_id, error: message });
        // Back to the queue (another host, or this one once the problem is fixed). The slot goes first: the requeue
        // ticks, and the job may be placed again right away.
        this.finalize(s);
        this.d.runs.onExecutorLost(s.agent_id, s.job_id, `agent container did not start: ${message}`);
        continue;
      }
      this.startErrors.delete(hostId);
      this.d.db
        .prepare(
          "UPDATE host_slots SET container_id = ?, state = CASE WHEN state = 'starting' THEN 'running' ELSE state END WHERE job_id = ?",
        )
        .run(res.container_id, s.job_id);
    }
  }

  onAgentExited(
    hostId: string,
    jobId: string,
    exitCode: number | null,
    detail: string | null,
    containerId?: string,
    output?: string | null,
  ): void {
    const s = one<SlotRow>(this.d.db, 'SELECT * FROM host_slots WHERE job_id = ? AND host_id = ?', jobId, hostId);
    if (!s) return;
    // A late exit of the job's previous container (the job was requeued and placed again) is not this slot's.
    if (containerId && s.container_id && s.container_id !== containerId) return;
    const out = output?.trimEnd() || null;
    // The container is removed after this: its last lines are the only record of why the agent ended (OBS-01).
    if (out && s.state !== 'stopping')
      this.log('warn', 'agent container output', { host_id: hostId, job_id: jobId, exit_code: exitCode, output: out });
    this.containerGone(s, exitCode, detail, out);
    // A slot is free now: start the next queued job at once, not on the next periodic tick.
    this.d.runs.tick();
  }

  onDoctorResult(hostId: string, requestId: string, report: HostDoctorReport): void {
    const expected = this.doctorRequests.get(hostId);
    if (expected && expected !== requestId) return; // an older run finished after a newer request
    this.doctorRequests.delete(hostId);
    this.d.db.prepare('UPDATE hosts SET doctor_json = ? WHERE id = ?').run(JSON.stringify(report), hostId);
    if (report.status !== 'fail') this.d.runs.tick();
  }

  onUpdateResult(hostId: string, p: UpdateResult): void {
    const r = this.row(hostId);
    const cur = parse<NonNullable<Host['update']>>(r.update_json);
    if (!cur || (this.updateRequests.get(hostId) ?? p.request_id) !== p.request_id) return;
    this.d.db
      .prepare('UPDATE hosts SET update_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...cur, state: p.state, detail: p.detail }), hostId);
  }

  // ------------------------------------------------------------------------------------------- reconcile

  /** Since when each host has reported Docker unreachable (in memory: a control restart starts the grace again). */
  private dockerDown = new Map<string, number>();

  private reconcileUnlessDockerDown(hostId: string, p: StatusPayload, strict: boolean): void {
    if (p.docker.reachable) {
      this.dockerDown.delete(hostId);
      this.reconcile(hostId, p.containers, strict);
      return;
    }
    const since = this.dockerDown.get(hostId) ?? this.ms();
    this.dockerDown.set(hostId, since);
    const minutes = Math.round((this.ms() - since) / 60_000);
    if (this.ms() - since <= DOCKER_DOWN_GRACE_MS) return;
    for (const s of this.slots(hostId)) {
      if (s.state !== 'stopping') this.failSlotJob(s, `Docker on this host has been unreachable for ${minutes} min`);
      this.finalize(s);
    }
  }

  /**
   * Compare the supervisor's container list with the slots. A job whose container exited or vanished fails;
   * containers of jobs control doesn't expect are stopped. `strict` = also time out slots that never got a container.
   */
  private reconcile(hostId: string, containers: AgentContainer[], strict: boolean): void {
    const byJob = new Map(containers.filter((c) => c.job_id).map((c) => [c.job_id!, c]));
    const slots = this.slots(hostId);
    for (const s of slots) {
      const c = byJob.get(s.job_id);
      if (c) {
        if (c.state === 'exited' || c.state === 'dead') this.containerGone(s, c.exit_code, `container ${c.state}`);
        else if (strict && s.state !== 'stopping' && this.neverConnected(s)) {
          // Running, but its agent can't reach control (wrong URL / network), or control refused it: fail the job, the
          // tick stops the container.
          const rejected = this.agents?.lastReject?.(s.token_id) ?? null;
          const why = rejected
            ? `control rejected the agent: ${rejected.message}; ${REJECT_FIX[rejected.code]}`
            : 'the agent container runs but its agent never connected to control: check ROVERQA_AGENT_CONTROL_URL / ROVERQA_AGENT_NETWORK on the host';
          this.startErrors.set(hostId, { message: why, at: this.ms() });
          this.failSlotJob(s, why);
        } else if (s.container_id !== c.container_id || s.state === 'starting')
          this.d.db
            .prepare(
              "UPDATE host_slots SET container_id = ?, state = CASE WHEN state = 'starting' THEN 'running' ELSE state END WHERE job_id = ?",
            )
            .run(c.container_id, s.job_id);
        continue;
      }
      if (s.container_id || s.state === 'stopping') this.containerGone(s, null, 'container is gone');
      else if (strict && this.ms() - Date.parse(s.created_at) > START_TIMEOUT_MS) {
        this.startErrors.set(hostId, { message: 'the container never appeared', at: this.ms() });
        this.finalize(s);
        this.d.runs.onExecutorLost(s.agent_id, s.job_id, 'agent container never appeared');
      }
    }
    const known = new Set(slots.map((s) => s.job_id));
    const stray = [...byJob.keys()].filter((j) => !known.has(j));
    if (stray.length > 0) this.link?.send(hostId, 'agents.stop', { job_ids: stray, grace_ms: this.d.stopGraceMs() });
  }

  /** The slot is older than START_TIMEOUT_MS and its pre-registered agent has never said hello. */
  private neverConnected(s: SlotRow): boolean {
    if (this.ms() - Date.parse(s.created_at) <= START_TIMEOUT_MS) return false;
    const a = one<{ last_heartbeat_at: string | null }>(this.d.db, 'SELECT last_heartbeat_at FROM agents WHERE id = ?', s.agent_id);
    return !!a && a.last_heartbeat_at === null;
  }

  private containerGone(s: SlotRow, exitCode: number | null, detail: string | null, output: string | null = null): void {
    if (s.state !== 'stopping') {
      let why = `agent container exited${exitCode === null ? '' : ` with code ${exitCode}`}${detail ? ` (${detail})` : ''}`;
      const last = output ? lastLine(this.d.redact ? this.d.redact(output) : output) : null;
      if (last) why += `; last output: ${last} (the agent's last lines are in control's log: agent container output)`;
      this.failSlotJob(s, why);
    }
    this.finalize(s);
  }

  /** The slot's job fails (its container exited, the host was revoked, Docker is down), unless it already ended. */
  private failSlotJob(s: SlotRow, detail: string): void {
    const job = one<Pick<RowOf<'jobs'>, 'status' | 'agent_id'>>(this.d.db, 'SELECT status, agent_id FROM jobs WHERE id = ?', s.job_id);
    if (!job || ['completed', 'failed', 'cancelled'].includes(job.status) || job.agent_id !== s.agent_id) return;
    this.d.runs.onJobStatus(s.agent_id, s.job_id, 'failed', detail);
  }

  /** The container is gone: revoke the per-job token, close any socket on it, drop the slot. */
  private finalize(s: SlotRow): void {
    try {
      this.d.auth.revoke(s.token_id);
    } catch {
      // already gone
    }
    this.agents?.disconnectToken(s.token_id);
    this.d.db.transaction(() => {
      // Only this slot: by then the job may hold a new one (requeued and placed again).
      this.d.db.prepare('DELETE FROM host_slots WHERE job_id = ? AND agent_id = ?').run(s.job_id, s.agent_id);
      this.d.db.prepare("UPDATE agents SET status = 'offline', current_job_id = NULL WHERE id = ?").run(s.agent_id);
    })();
  }

  // ------------------------------------------------------------------------------------------- scheduling

  /** Hosts that take jobs (online, not draining), with their slots and how many are free. */
  private schedulable(): { id: string; max: number; free: number }[] {
    return (
      all<RowOf<'hosts'>>(
        this.d.db,
        "SELECT * FROM hosts WHERE platform = 'docker' AND revoked_at IS NULL AND draining = 0 ORDER BY created_at, id",
      )
        .map((r) => ({ r, h: this.view(r) }))
        .filter(({ h }) => h.status === 'online')
        // Containers of finished jobs still count until they are gone: never more than max_agents containers.
        .map(({ r, h }) => ({ id: r.id as string, max: h.max_agents, free: Math.max(0, h.max_agents - this.slots(r.id).length) }))
    );
  }

  /** Hosts that can take a job now, most free slots first. */
  private candidates(): { id: string; free: number }[] {
    return this.schedulable()
      .filter((c) => c.free > 0)
      .sort((a, b) => b.free - a.free);
  }

  /** JobPlacer: slots of the hosts that take jobs now, and the free ones (the dispatcher's verification reserve). */
  capacity(): { total: number; free: number } {
    const hosts = this.schedulable();
    return { total: hosts.reduce((n, h) => n + h.max, 0), free: hosts.reduce((n, h) => n + h.free, 0) };
  }

  /**
   * JobPlacer: put a queued job on a host with a free slot. Pre-registers the agent that will run it (with its own
   * agent token) and asks the supervisor for a container. Returns the agent id for the job.assign, or null.
   */
  place(job: Job): string | null {
    // The job's previous container (rejected or requeued) still winds down: one container per job at a time, and its
    // slot is keyed by the job. It is placed again once that container is gone (see onAgentExited).
    if (one(this.d.db, 'SELECT 1 FROM host_slots WHERE job_id = ?', job.id)) return null;
    const target = this.candidates()[0];
    if (!target || !this.link) return null;
    const r = this.row(target.id);
    const t = this.ms();
    const n = one<{ n: number }>(this.d.db, 'SELECT COUNT(*) AS n FROM agents WHERE host_id = ?', r.id)!.n + 1;
    const agentName = `${r.name}-${n}`;
    const { token, secret } = this.d.auth.createToken(`host ${r.name}: ${job.id}`, 'agent');
    const agentId = newId('agent', t);
    this.d.db.transaction(() => {
      this.d.db
        .prepare(
          "INSERT INTO agents (id, name, platform, version, status, token_id, created_at, host_id) VALUES (?, ?, 'linux-container', '', 'offline', ?, ?, ?)",
        )
        .run(agentId, agentName, token.id, this.now(), r.id);
      this.d.db
        .prepare("INSERT INTO host_slots (job_id, host_id, agent_id, token_id, state, created_at) VALUES (?, ?, ?, ?, 'starting', ?)")
        .run(job.id, r.id, agentId, token.id, this.now());
    })();
    const sent = this.link.send(r.id, 'agents.start', {
      request_id: ulid(t),
      image: r.agent_image!,
      agents: [{ job_id: job.id, agent_name: agentName, agent_token: secret, control_url: this.d.publicUrl(), env: this.agentEnv(job) }],
    });
    if (!sent) {
      const s = one<SlotRow>(this.d.db, 'SELECT * FROM host_slots WHERE job_id = ?', job.id)!;
      this.finalize(s);
      return null;
    }
    this.log('info', 'job placed on host', { job_id: job.id, host_id: r.id, agent_id: agentId });
    return agentId;
  }

  /**
   * Env for the job's agent container. `roverqa-agent run` needs the app's URL; a manual agent has it in its own env,
   * a host-started one only gets what control sends: the project's ready URL (the app's URL as agents reach it).
   */
  private agentEnv(job: Job): Record<string, string> {
    try {
      const ready = this.d.store.project(job.project_id).target.ready;
      return ready.kind === 'url' ? { ROVERQA_APP_URL: ready.url } : {};
    } catch {
      return {};
    }
  }

  /** JobPlacer: the job ended or went back to the queue. Its container gets time to flush and exit on its own. */
  release(jobId: string): void {
    this.d.db
      .prepare("UPDATE host_slots SET state = 'stopping', ended_at = ? WHERE job_id = ? AND state != 'stopping'")
      .run(this.now(), jobId);
  }

  /** Periodic: stop containers of finished jobs that didn't exit on their own; drop slots of gone hosts. */
  tick(): void {
    const now = this.ms();
    const grace = this.d.stopGraceMs() + EXIT_SLACK_MS;
    for (const s of all<SlotRow>(this.d.db, "SELECT * FROM host_slots WHERE state = 'stopping' ORDER BY ended_at")) {
      const age = now - Date.parse(s.ended_at ?? s.created_at);
      if (age < grace) continue;
      if (this.connected(s.host_id))
        wired(this.link, 'hosts.link').send(s.host_id, 'agents.stop', { job_ids: [s.job_id], grace_ms: this.d.stopGraceMs() });
      else if (age > 2 * grace) this.finalize(s);
    }
    this.requeueLost(now);
  }

  /**
   * A host that stays offline past HOST_LOST_MS (crashed, rebooted, cut off) never reports its agents' exits: give
   * up its slots and send their jobs back to the queue, unless the agent itself is still connected (only the
   * supervisor is gone). Jobs being stopped are left to end as they are.
   */
  private requeueLost(now: number): void {
    const hosts = all<Pick<RowOf<'hosts'>, 'id' | 'name' | 'last_seen_at' | 'created_at'>>(
      this.d.db,
      "SELECT DISTINCT h.id, h.name, h.last_seen_at, h.created_at FROM hosts h JOIN host_slots s ON s.host_id = h.id WHERE s.state IN ('starting', 'running')",
    );
    for (const h of hosts) {
      const since = Math.max(Date.parse(h.last_seen_at ?? h.created_at), this.startedAt);
      if (this.connected(h.id) || now - since < HOST_LOST_MS) continue;
      for (const s of this.slots(h.id, ['starting', 'running'])) {
        if (this.d.runs.link?.isConnected(s.agent_id)) continue;
        const job = one<Pick<RowOf<'jobs'>, 'status' | 'agent_id'>>(this.d.db, 'SELECT status, agent_id FROM jobs WHERE id = ?', s.job_id);
        const active = !!job && job.agent_id === s.agent_id && ['assigned', 'starting', 'running', 'paused'].includes(job.status);
        if (job && job.agent_id === s.agent_id && !active) continue;
        this.finalize(s);
        if (!active) continue;
        this.log('warn', 'host offline: job requeued', { host_id: h.id, job_id: s.job_id });
        this.d.runs.onExecutorLost(s.agent_id, s.job_id, `host ${h.name} offline for more than ${HOST_LOST_MS / 60_000} min`);
      }
    }
  }
}

/** The last non-empty line of an agent's output, cut to LAST_LINE_MAX characters (the job outcome is one line). */
function lastLine(output: string): string | null {
  const line = output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1);
  if (!line) return null;
  return line.length > LAST_LINE_MAX ? `${line.slice(0, LAST_LINE_MAX - 1)}…` : line;
}
const LAST_LINE_MAX = 300;
