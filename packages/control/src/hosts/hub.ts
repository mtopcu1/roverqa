// Supervisor WebSocket hub at HOST_WS_PATH.
//
//   upgrade (Bearer host credential) → host.hello (≤ hello timeout) → host.welcome | host.reject + close code
//   host.status every heartbeat interval (full state; control reconciles), offline after MISSED_HEARTBEATS_OFFLINE
//
// Not durable: anything lost while a supervisor is offline is recovered by reconciling its next container list.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  CloseCode,
  HOST_FEATURE_APP_HEALTH,
  HOST_PROTOCOL_VERSION,
  HOST_WS_PATH,
  HostControlMessage,
  HostMessage,
  type Logger,
  type LogLevel,
  MISSED_HEARTBEATS_OFFLINE,
  type RejectCode,
  SUPPORTED_HOST_PROTOCOL_VERSIONS,
} from '@roverqa/shared';
import { type WebSocket, WebSocketServer } from 'ws';
import type { AppHealthBook } from '../health/app-health.js';
import type { Clock } from '../util/clock.js';
import { ulid } from '../util/ids.js';
import { closeConn, errorText, markClosed, type TransportConn, upgradeAt } from '../ws/transport.js';
import type { HostLink, Hosts } from './hosts.js';
import { WarmPools } from './warm-pools.js';

export interface HostHubDeps {
  clock: Clock;
  hosts: Hosts;
  heartbeatMs: () => number;
  helloTimeoutMs?: number;
  log?: Logger;
  /** Target-app health: the apps the hosts watch, and where their reports go (health/app-health.ts). */
  apps?: AppHealthBook;
}

interface Conn extends TransportConn {
  hostId: string;
  hello: boolean;
  lastSeen: number;
  /** The supervisor checks apps (it listed HOST_FEATURE_APP_HEALTH). */
  checksApps: boolean;
}

export class HostHub implements HostLink {
  /** Each host's warm pool, as its last host.status reported it (the Warm pool health row). */
  readonly warmPools = new WarmPools();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  private conns = new Map<string, Conn>();
  private all = new Set<Conn>();
  private shuttingDown = false;

  constructor(private d: HostHubDeps) {
    d.hosts.link = this;
    if (d.apps)
      d.apps.link = {
        watch: (targets, interval_ms) => {
          for (const c of this.appWatchers()) this.sendTo(c, 'apps.watch', { targets, interval_ms });
        },
        check: (request_id, keys) => this.appWatchers().filter((c) => this.sendTo(c, 'apps.check', { request_id, keys })).length,
        watchers: () => this.appWatchers().length,
      };
  }

  /** Connected supervisors that check apps. */
  private appWatchers(): Conn[] {
    return [...this.conns.values()].filter((c) => c.checksApps);
  }

  private log(level: LogLevel, msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(level, msg, extra);
  }

  /** Node `upgrade` handler. Returns false when the path isn't the host socket. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    return upgradeAt(this.wss, HOST_WS_PATH, req, socket, head, (ws, secret) => this.onConnection(ws, secret));
  }

  private frame(type: string, payload: unknown): string {
    const now = this.d.clock.now();
    return JSON.stringify(
      HostControlMessage.parse({ v: HOST_PROTOCOL_VERSION, id: ulid(now.getTime()), ts: now.toISOString(), type, payload }),
    );
  }

  private sendTo(c: Conn, type: string, payload: unknown): boolean {
    // nosemgrep: node_logic_bypass -- readyState is the socket state from the ws library, not user data
    if (c.closed || c.ws.readyState !== c.ws.OPEN) return false;
    c.ws.send(this.frame(type, payload));
    return true;
  }

  send: HostLink['send'] = (hostId, type, payload) => {
    const c = this.conns.get(hostId);
    return c ? this.sendTo(c, type, payload) : false;
  };

  isConnected(hostId: string): boolean {
    return this.conns.has(hostId);
  }

  disconnect(hostId: string): void {
    for (const c of this.all) if (c.hostId === hostId) this.reject(c, 'revoked', 'the host was revoked', CloseCode.revoked);
    this.conns.delete(hostId);
  }

  private close(c: Conn, code: number, reason: string): void {
    closeConn(c, code, reason);
  }

  private reject(c: Conn, code: RejectCode, message: string, close: number): void {
    // Without this an operator sees a host that never connects, and nothing in control's log says why.
    this.log('warn', 'host rejected', { code, message, host_id: c.hostId || null });
    this.sendTo(c, 'host.reject', { code, message, supported_versions: [...SUPPORTED_HOST_PROTOCOL_VERSIONS] });
    this.close(c, close, message);
  }

  private onConnection(ws: WebSocket, secret: string | null): void {
    const c: Conn = {
      ws,
      hostId: '',
      hello: false,
      lastSeen: this.d.clock.now().getTime(),
      helloTimer: null,
      closed: false,
      checksApps: false,
    };
    this.all.add(c);
    ws.on('close', () => this.onClose(c));
    ws.on('error', () => {});
    const v = secret ? this.d.hosts.verifyCredential(secret) : { status: 'unknown' as const };
    if (v.status !== 'ok') {
      if (v.status === 'revoked') this.reject(c, 'revoked', 'the host was revoked', CloseCode.revoked);
      else this.reject(c, 'bad_token', 'missing or invalid host credential', CloseCode.badToken);
      return;
    }
    c.hostId = v.hostId;
    c.helloTimer = setTimeout(
      () => this.reject(c, 'protocol_error', 'no hello in time', CloseCode.helloTimeout),
      this.d.helloTimeoutMs ?? 10_000,
    );
    ws.on('message', (data) => {
      try {
        this.onFrame(c, data.toString());
      } catch (e) {
        const message = errorText(e);
        this.log('warn', 'host protocol error', { host_id: c.hostId, message });
        this.close(c, CloseCode.protocolError, message);
      }
    });
  }

  private onClose(c: Conn): void {
    markClosed(c);
    this.all.delete(c);
    if (!this.shuttingDown && c.hello && this.conns.get(c.hostId) === c) {
      this.conns.delete(c.hostId);
      this.d.hosts.onDisconnected(c.hostId);
    }
  }

  private onFrame(c: Conn, raw: string): void {
    if (c.closed) return;
    const msg = HostMessage.parse(JSON.parse(raw));
    c.lastSeen = this.d.clock.now().getTime();
    if (!c.hello) {
      if (msg.type !== 'host.hello') throw new Error(`expected host.hello, got ${msg.type}`);
      this.onHello(c, msg);
      return;
    }
    const hosts = this.d.hosts;
    switch (msg.type) {
      case 'host.hello':
        throw new Error('host.hello sent twice');
      case 'host.status':
        this.warmPools.note(c.hostId, msg.payload.warm);
        hosts.onStatus(c.hostId, msg.payload);
        return;
      case 'agents.started':
        hosts.onAgentsStarted(c.hostId, msg.payload.results);
        return;
      case 'agent.exited':
        hosts.onAgentExited(
          c.hostId,
          msg.payload.job_id,
          msg.payload.exit_code,
          msg.payload.detail,
          msg.payload.container_id,
          msg.payload.output,
        );
        return;
      case 'doctor.result':
        hosts.onDoctorResult(c.hostId, msg.payload.request_id, msg.payload.report);
        return;
      case 'apps.health':
        this.d.apps?.hostReport(c.hostId, this.hostName(c.hostId), msg.payload.request_id, msg.payload.results);
        return;
      case 'update.result':
        hosts.onUpdateResult(c.hostId, msg.payload);
        return;
      case 'log':
        this.log(msg.payload.level, `host: ${msg.payload.message}`, { host_id: c.hostId });
        return;
    }
  }

  private onHello(c: Conn, msg: Extract<HostMessage, { type: 'host.hello' }>): void {
    if (c.helloTimer) clearTimeout(c.helloTimer);
    c.helloTimer = null;
    const h = msg.payload;
    if (!(SUPPORTED_HOST_PROTOCOL_VERSIONS as readonly number[]).includes(h.protocol_version)) {
      this.reject(c, 'version_unsupported', `host protocol ${h.protocol_version} is not supported`, CloseCode.versionUnsupported);
      return;
    }
    if (h.host_id !== c.hostId) {
      this.reject(c, 'bad_token', `the credential belongs to another host than ${h.host_id}`, CloseCode.badToken);
      return;
    }
    const prev = this.conns.get(c.hostId);
    if (prev && prev !== c) {
      this.conns.delete(c.hostId);
      this.close(prev, CloseCode.replacedByNewConnection, 'replaced by a new connection');
    }
    c.hello = true;
    this.conns.set(c.hostId, c);
    const { config, keep_job_ids } = this.d.hosts.onHello(c.hostId, h);
    this.sendTo(c, 'host.welcome', {
      protocol_version: HOST_PROTOCOL_VERSION,
      host_id: c.hostId,
      config,
      keep_job_ids,
      server_time: this.d.clock.now().toISOString(),
    });
    this.log('info', 'host connected', { host_id: c.hostId, hostname: h.hostname, version: h.supervisor_version });
    this.d.hosts.afterWelcome(c.hostId);
    c.checksApps = !!h.features?.includes(HOST_FEATURE_APP_HEALTH);
    if (c.checksApps && this.d.apps) this.sendTo(c, 'apps.watch', { targets: this.d.apps.watching(), interval_ms: this.d.apps.intervalMs });
  }

  private hostName(hostId: string): string {
    try {
      return this.d.hosts.get(hostId).name;
    } catch {
      return hostId;
    }
  }

  /** Close every supervisor whose last frame is older than MISSED_HEARTBEATS_OFFLINE intervals. */
  checkHeartbeats(): void {
    const cutoff = this.d.clock.now().getTime() - MISSED_HEARTBEATS_OFFLINE * this.d.heartbeatMs();
    for (const [hostId, c] of this.conns) {
      if (c.lastSeen < cutoff) {
        this.conns.delete(hostId);
        this.close(c, 1001, 'missed heartbeats');
        this.d.hosts.onDisconnected(hostId);
      }
    }
  }

  closeAll(): void {
    this.shuttingDown = true;
    this.conns.clear();
    for (const c of this.all) this.close(c, CloseCode.normal, 'control shutting down');
    this.wss.close();
  }
}
