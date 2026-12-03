// Agent WebSocket hub at AGENT_WS_PATH (decisions P1-P7).
//
//   upgrade (Bearer agent token) → hello (≤ HELLO_TIMEOUT_MS) → welcome | reject + close code
//   durable frames: per-direction seq, cumulative ack, resend after reconnect
//   rpc.request → rpc.response, heartbeat → heartbeat.ack, offline after MISSED_HEARTBEATS_OFFLINE

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  type ActionFact,
  AGENT_MESSAGE_TYPES,
  AGENT_WS_PATH,
  AgentMessage,
  ASSIGNMENT_REQUEST_FRAME,
  CloseCode,
  ControlMessage,
  DURABLE_AGENT_MESSAGES,
  errorMessage,
  type Logger,
  type LogLevel,
  MISSED_HEARTBEATS_OFFLINE,
  PROTOCOL_VERSION,
  RECORD_AGENT_FRAMES,
  type ReproProgress,
  RPC_METHODS,
  type RpcError,
  type RpcMethod,
  type RpcParams,
  SUPPORTED_PROTOCOL_VERSIONS,
  UnknownAgentFrame,
} from '@roverqa/shared';
import { type WebSocket, WebSocketServer } from 'ws';
import type { ZodError, z } from 'zod';
import type { Auth } from '../auth.js';
import type { BlobStore } from '../blobs.js';
import type { CheckerHost } from '../checker/host.js';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { Findings } from '../findings/findings.js';
import type { MapProvider } from '../map/provider.js';
import type { AgentLink, DurableControlType, DurablePayload, Runs } from '../runs/runs.js';
import type { RawStore } from '../store/raw.js';
import { agentFromRow, all, one, type RowOf } from '../store/rows.js';
import type { Usage } from '../usage/usage.js';
import type { Clock } from '../util/clock.js';
import { ControlError } from '../util/errors.js';
import { newId, ulid } from '../util/ids.js';
import { agentFrames, RecordFrames } from './records.js';
import { dispatchRpc, type RpcHandlers, rpcHandlers } from './rpc.js';
import { AgentScope } from './scope.js';
import { closeConn, errorText, markClosed, type TransportConn, upgradeAt } from './transport.js';

/** Why control refused an agent's connection (AgentHub.lastReject). */
export interface AgentRejection {
  code: 'bad_token' | 'version_unsupported' | 'revoked' | 'protocol_error';
  message: string;
  at: string;
}

export interface HubDeps {
  db: Db;
  clock: Clock;
  bus: EventBus;
  auth: Auth;
  store: RawStore;
  /** The map: screen identity, routes, steering feed, recall (map/provider.ts). */
  map: MapProvider;
  findings: Findings;
  usage: Usage;
  blobs: BlobStore;
  runs: Runs;
  heartbeatMs: () => number;
  helloTimeoutMs?: number;
  /** An agent's live progress on a repro job (not durable; the pipeline view keeps the latest per job). */
  reproProgress?: (p: ReproProgress) => void;
  log?: Logger;
  /** Where action facts go: stored for the engine while it is enabled (engine/facts.ts). Missing: dropped. */
  facts?: { take(fact: ActionFact): void; recordStored?(): void };
  /** Keeps secret values out of the persisted outbox: `persist` strips them, `resend` resolves them again. */
  outboxSecrets?: { persist(type: string, payload: unknown): unknown; resend(type: string, payload: unknown): unknown };
}

interface Conn extends TransportConn {
  tokenId: string;
  agentId: string | null;
  queue: Promise<void>;
  /** Idle heartbeats in a row while control still has a running job on this agent (see onHeartbeat). */
  lostJobBeats?: number;
}

/** The durable frames this control takes: the ones of protocol 1 and the record frames (ws/records.ts). */
const TAKEN_DURABLE = [...DURABLE_AGENT_MESSAGES, ...RECORD_AGENT_FRAMES] as const;
const DURABLE = new Set<string>(TAKEN_DURABLE);
const KNOWN = new Set<string>(AGENT_MESSAGE_TYPES);
/**
 * An agent that reports idle (no job) this many heartbeats in a row while control has a started job on it lost that
 * job (restarted container, crash): the job fails instead of blocking the agent and the queue forever.
 */
export const LOST_JOB_HEARTBEATS = 2;
const STARTED = ['starting', 'running', 'paused', 'stopping'];
type AgentMsg = AgentMessage;

export class AgentHub implements AgentLink {
  private wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private conns = new Map<string, Conn>();
  private all = new Set<Conn>();
  private rejections = new Map<string, AgentRejection>();
  private shuttingDown = false;
  private scope: AgentScope;
  private readonly rpcHandlers: RpcHandlers;
  private readonly records: RecordFrames;

  constructor(private d: HubDeps) {
    d.runs.link = this;
    this.records = new RecordFrames({
      store: d.store,
      now: () => this.now(),
      log: (level, msg, extra) => this.log(level, msg, extra),
      recordStored: () => d.facts?.recordStored?.(),
      atomically: (fn) => d.db.transaction(fn)(),
    });
    this.scope = new AgentScope(d.db, () => d.clock.now().getTime());
    this.rpcHandlers = rpcHandlers(d);
    this.markAllOffline();
  }

  /**
   * Control's wiring hook (checker/host.ts): the record frames go to the handlers the modules of this control add,
   * and a job that belongs to no run gets the checker of the lead it replays.
   */
  register(host: Pick<CheckerHost, 'checkers'>): void {
    this.records.frames = agentFrames(host);
    this.records.checkerOfJob = (jobId) => {
      const checker = host.checkers.forJob(jobId).checker;
      return checker.known ? checker.value : null;
    };
  }

  /**
   * At startup no agent is connected yet. After a crash (no graceful closeAll) the rows still say idle/busy, and
   * nothing would ever mark them offline: their jobs and runs stayed running forever. An agent that reconnects goes
   * back to idle/busy on hello; one that doesn't is lost after LOST_AGENT_MS like any offline agent. An agent that
   * never sent a heartbeat counts from now.
   */
  private markAllOffline(): void {
    const n = this.d.db
      .prepare("UPDATE agents SET status = 'offline', last_heartbeat_at = COALESCE(last_heartbeat_at, ?) WHERE status != 'offline'")
      .run(this.now()).changes;
    if (n) this.log('info', 'agents marked offline until they reconnect', { agents: n });
  }

  private now() {
    return this.d.clock.now().toISOString();
  }
  private log(level: LogLevel, msg: string, extra?: Record<string, unknown>) {
    this.d.log?.(level, msg, extra);
  }

  // ------------------------------------------------------------------------------------------- transport

  /** Node `upgrade` handler. Returns false when the path isn't the agent socket (let others handle it). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    return upgradeAt(this.wss, AGENT_WS_PATH, req, socket, head, (ws, secret) => this.onConnection(ws, secret));
  }

  private frame(type: string, payload: unknown, seq?: number): string {
    const msg = { v: PROTOCOL_VERSION, id: ulid(this.d.clock.now().getTime()), ts: this.now(), type, payload, ...(seq ? { seq } : {}) };
    return JSON.stringify(ControlMessage.parse(msg));
  }

  private send(c: Conn, type: string, payload: unknown): void {
    // nosemgrep: node_logic_bypass -- readyState is the socket state from the ws library, not user data
    if (!c.closed && c.ws.readyState === c.ws.OPEN) c.ws.send(this.frame(type, payload));
  }

  private close(c: Conn, code: number, reason: string): void {
    closeConn(c, code, reason);
  }

  private reject(c: Conn, code: AgentRejection['code'], message: string, close: number): void {
    // Without this the agent's job later reads as "never connected" (a network problem), and control logs nothing.
    this.log('warn', 'agent rejected', { code, message, token_id: c.tokenId || null, agent_id: c.agentId });
    if (c.tokenId) this.rejections.set(c.tokenId, { code, message, at: this.now() });
    this.send(c, 'reject', { code, message, supported_versions: [...SUPPORTED_PROTOCOL_VERSIONS] });
    this.close(c, close, message);
  }

  /** The last time control refused a connection with this agent token (kept in memory), or null. */
  lastReject(tokenId: string): AgentRejection | null {
    return this.rejections.get(tokenId) ?? null;
  }

  private onConnection(ws: WebSocket, secret: string | null): void {
    const c: Conn = { ws, tokenId: '', agentId: null, queue: Promise.resolve(), helloTimer: null, closed: false };
    this.all.add(c);
    ws.on('close', () => this.onClose(c));
    ws.on('error', () => {});
    // nosemgrep: node_secret -- the bearer token read from the request, not a hardcoded value
    const v = secret ? this.d.auth.verifyToken(secret, 'agent') : { status: 'unknown' as const };
    if (v.status !== 'ok') {
      if (v.status === 'revoked') this.reject(c, 'revoked', 'agent token was revoked', CloseCode.revoked);
      else this.reject(c, 'bad_token', 'missing or invalid agent token', CloseCode.badToken);
      return;
    }
    c.tokenId = v.token.id;
    c.helloTimer = setTimeout(
      () => this.reject(c, 'protocol_error', 'no hello in time', CloseCode.helloTimeout),
      this.d.helloTimeoutMs ?? 10_000,
    );
    ws.on('message', (data) => {
      c.queue = c.queue.then(() => this.onFrame(c, data.toString())).catch((e) => this.fail(c, e));
    });
  }

  private fail(c: Conn, e: unknown): void {
    const message = errorText(e);
    this.log('warn', 'agent protocol error', { agent_id: c.agentId, message });
    this.close(c, CloseCode.protocolError, message);
  }

  private onClose(c: Conn): void {
    markClosed(c);
    this.all.delete(c);
    if (!this.shuttingDown && c.agentId && this.conns.get(c.agentId) === c) {
      this.conns.delete(c.agentId);
      this.d.db.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(c.agentId);
      this.log('info', 'agent disconnected', { agent_id: c.agentId });
      this.d.runs.onAgentOffline(c.agentId);
    }
  }

  /** A token was revoked: close its live connections with 4005 (the agent must not keep working on it). */
  disconnectToken(tokenId: string): void {
    for (const c of this.all) if (c.tokenId === tokenId) this.reject(c, 'revoked', 'agent token was revoked', CloseCode.revoked);
  }

  isConnected(agentId: string): boolean {
    return this.conns.has(agentId);
  }

  /** Close every connection (shutdown). */
  closeAll(): void {
    this.shuttingDown = true;
    for (const agentId of this.conns.keys()) this.d.db.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(agentId);
    this.conns.clear();
    for (const c of this.all) this.close(c, CloseCode.normal, 'control shutting down');
    this.wss.close();
  }

  // ------------------------------------------------------------------------------------------- frames

  private async onFrame(c: Conn, raw: string): Promise<void> {
    if (c.closed) return;
    const data: unknown = JSON.parse(raw);
    const parsed = AgentMessage.safeParse(data);
    if (!parsed.success) {
      // A frame type this build doesn't know (a newer agent's) is acked and dropped, not a protocol error: closing
      // would make the agent resend it forever. A known type with a bad payload still closes the connection.
      const other = UnknownAgentFrame.safeParse(data);
      if (c.agentId && other.success && !KNOWN.has(other.data.type)) return this.onUnknownFrame(c, other.data);
      throw parsed.error;
    }
    const msg = parsed.data;
    if (!c.agentId) {
      if (msg.type !== 'hello') throw new Error(`expected hello, got ${msg.type}`);
      return this.onHello(c, msg);
    }
    if (msg.type === 'hello') throw new Error('hello sent twice');
    if (DURABLE.has(msg.type)) return this.onDurable(c, msg as AgentMsg & { seq: number });
    switch (msg.type) {
      case 'heartbeat':
        return this.onHeartbeat(c, msg);
      case 'ack':
        return this.onAck(c, msg.payload.up_to_seq);
      case 'rpc.request':
        return this.onRpc(c, msg.payload.request_id, msg.payload.method, msg.payload.params);
      case 'log':
        this.log(msg.payload.level, `agent: ${msg.payload.message}`, { agent_id: c.agentId, job_id: msg.payload.job_id });
        return;
      case 'repro.progress': {
        // Not durable, so nothing to ack: progress about a job or finding that isn't this agent's is logged and dropped.
        const p = msg.payload;
        try {
          this.scope.reproProgress(c.agentId, p);
        } catch (e) {
          if (!(e instanceof ControlError)) throw e;
          this.log('warn', 'agent sent repro progress outside its jobs: dropped', {
            agent_id: c.agentId,
            job_id: p.job_id,
            message: e.message,
          });
          return;
        }
        this.d.reproProgress?.(p);
        return;
      }
      case 'assignment.request':
        return this.onAssignmentRequest(c, c.agentId, msg.payload);
    }
  }

  /**
   * Not durable, so nothing to ack. The answer is always an offer under the same request id: with the assignment the
   * steering module opened, or without one (the agent explores by itself). A job that isn't this agent's gets none.
   */
  private async onAssignmentRequest(c: Conn, agentId: string, p: { request_id: string; job_id: string }): Promise<void> {
    let assignment: Awaited<ReturnType<RecordFrames['assignmentRequest']>>;
    try {
      this.scope.job(agentId, p.job_id);
      assignment = await this.records.assignmentRequest(agentId, p.job_id);
    } catch (e) {
      this.log('warn', 'no assignment for an agent request', { agent_id: agentId, job_id: p.job_id, error: errorText(e) });
    }
    this.send(c, 'assignment.offer', { request_id: p.request_id, job_id: p.job_id, ...(assignment ? { assignment } : {}) });
  }

  private onHello(c: Conn, msg: Extract<AgentMsg, { type: 'hello' }>): void {
    if (c.helloTimer) clearTimeout(c.helloTimer);
    c.helloTimer = null;
    const h = msg.payload;
    if (!(SUPPORTED_PROTOCOL_VERSIONS as readonly number[]).includes(h.protocol_version) || msg.v !== PROTOCOL_VERSION) {
      this.reject(c, 'version_unsupported', `protocol ${h.protocol_version} is not supported`, CloseCode.versionUnsupported);
      return;
    }
    const db = this.d.db;
    const now = this.now();
    // An agent started by a host supervisor has no id yet; control pre-registered one for its per-job token.
    let agentId =
      h.agent_id ?? one<{ id: string }>(db, 'SELECT id FROM agents WHERE token_id = ? AND host_id IS NOT NULL', c.tokenId)?.id ?? null;
    const existing = agentId ? one<RowOf<'agents'>>(db, 'SELECT * FROM agents WHERE id = ?', agentId) : undefined;
    if (existing?.token_id && existing.token_id !== c.tokenId) {
      this.reject(c, 'bad_token', `agent ${agentId} belongs to another token`, CloseCode.badToken);
      return;
    }
    // Agents can share one token (compose), so the token alone doesn't prove which agent is talking: claiming an
    // existing id also needs the resume token control gave that agent in its last welcome.
    if (h.agent_id && existing?.resume_token && !resumeTokenMatches(existing.resume_token, h.resume.resume_token)) {
      this.log('warn', 'agent claimed an existing agent id without its resume token: rejected', { agent_id: agentId });
      this.reject(
        c,
        'bad_token',
        `agent ${agentId}: resume token does not match (if this agent lost its state, clear its buffer directory to register as a new agent)`,
        CloseCode.badToken,
      );
      return;
    }
    agentId ??= newId('agent', this.d.clock.now().getTime());
    // The resume token stays the same across reconnects (a lost welcome must not lock the agent out); only its hash
    // is stored. A first contact, a host-started agent's first hello, or a row from before hashing gets a new one.
    const resumeToken =
      h.agent_id && existing?.resume_token && h.resume.resume_token ? h.resume.resume_token : randomBytes(18).toString('base64url');
    if (existing) {
      db.prepare(
        "UPDATE agents SET name = ?, platform = ?, version = ?, token_id = ?, resume_token = ?, last_heartbeat_at = ?, status = CASE WHEN current_job_id IS NULL THEN 'online' ELSE 'busy' END WHERE id = ?",
      ).run(h.agent_name, h.platform, h.agent_version, c.tokenId, hashResumeToken(resumeToken), now, agentId);
    } else {
      db.prepare(
        "INSERT INTO agents (id, name, platform, version, status, token_id, last_heartbeat_at, resume_token, created_at) VALUES (?, ?, ?, ?, 'online', ?, ?, ?, ?)",
      ).run(agentId, h.agent_name, h.platform, h.agent_version, c.tokenId, now, hashResumeToken(resumeToken), now);
    }
    const prev = this.conns.get(agentId);
    if (prev && prev !== c) {
      this.conns.delete(agentId);
      this.close(prev, CloseCode.replacedByNewConnection, 'replaced by a new connection');
    }
    c.agentId = agentId;
    this.conns.set(agentId, c);
    const row = one<RowOf<'agents'>>(db, 'SELECT * FROM agents WHERE id = ?', agentId)!;
    this.log('info', 'agent connected', {
      agent_id: agentId,
      agent_name: row.name,
      host_id: row.host_id ?? null,
      version: h.agent_version,
      resumed: !!prev,
    });
    this.send(c, 'welcome', {
      protocol_version: PROTOCOL_VERSION,
      agent_id: agentId,
      connection_id: ulid(),
      resume_token: resumeToken,
      heartbeat_interval_ms: this.d.heartbeatMs(),
      last_agent_seq: row.last_agent_seq,
      server_time: now,
      // The agent sends a frame added after protocol 1 (OPTIONAL_AGENT_FRAMES) only when it is listed here.
      accepted_frames: [...TAKEN_DURABLE, ASSIGNMENT_REQUEST_FRAME],
    });
    // Resume: everything the agent hasn't processed yet, in order.
    this.markAcked(agentId, h.resume.last_control_seq);
    for (const m of all<RowOf<'agent_outbox'>>(
      db,
      'SELECT * FROM agent_outbox WHERE agent_id = ? AND acked_at IS NULL AND seq > ? ORDER BY seq',
      agentId,
      h.resume.last_control_seq,
    )) {
      if (c.closed) continue;
      const hook = this.d.outboxSecrets;
      if (!hook) c.ws.send(m.message_json);
      else {
        const f = JSON.parse(m.message_json);
        c.ws.send(JSON.stringify({ ...f, payload: hook.resend(f.type, f.payload) }));
      }
    }
    this.emitAgent(agentId);
    this.d.runs.tick();
  }

  private emitAgent(agentId: string): void {
    const r = one<RowOf<'agents'>>(this.d.db, 'SELECT * FROM agents WHERE id = ?', agentId);
    if (!r) return;
    const a = agentFromRow(r);
    this.d.bus.publish(null, {
      type: 'agent.updated',
      agent: a,
      status: a.status === 'busy' ? 'busy' : a.status === 'paused' ? 'paused' : 'idle',
    });
  }

  private onHeartbeat(c: Conn, msg: Extract<AgentMsg, { type: 'heartbeat' }>): void {
    const map = { idle: 'online', starting: 'busy', busy: 'busy', paused: 'paused', stopping: 'busy', updating: 'busy' } as const;
    const status = map[msg.payload.status];
    const before = one<{ status: string }>(this.d.db, 'SELECT status FROM agents WHERE id = ?', c.agentId)?.status;
    this.d.db.prepare('UPDATE agents SET last_heartbeat_at = ?, status = ? WHERE id = ?').run(this.now(), status, c.agentId);
    this.send(c, 'heartbeat.ack', { server_time: this.now() });
    this.checkLostJob(c, msg.payload.status === 'idle' && msg.payload.job_id === null);
    if (before !== status) {
      this.emitAgent(c.agentId!);
      if (status === 'online') this.d.runs.tick();
    }
  }

  private checkLostJob(c: Conn, idle: boolean): void {
    const cur = idle
      ? one<{ current_job_id: string | null }>(this.d.db, 'SELECT current_job_id FROM agents WHERE id = ?', c.agentId)?.current_job_id
      : null;
    const job = cur ? one<{ status: string }>(this.d.db, 'SELECT status FROM jobs WHERE id = ?', cur) : undefined;
    if (!cur || !job || !STARTED.includes(job.status)) {
      c.lostJobBeats = 0;
      return;
    }
    c.lostJobBeats = (c.lostJobBeats ?? 0) + 1;
    if (c.lostJobBeats < LOST_JOB_HEARTBEATS) return;
    c.lostJobBeats = 0;
    this.log('warn', 'agent reports no job while control has one running on it: requeueing the job', { agent_id: c.agentId, job_id: cur });
    this.d.runs.onExecutorLost(c.agentId!, cur, 'the agent no longer runs this job (it restarted or lost it)');
  }

  private markAcked(agentId: string, upTo: number): void {
    const db = this.d.db;
    // An acked frame is never resent: delete it, so the outbox holds only what the agent still has to take.
    db.prepare('DELETE FROM agent_outbox WHERE agent_id = ? AND seq <= ?').run(agentId, upTo);
    db.prepare('UPDATE agents SET acked_control_seq = MAX(acked_control_seq, ?) WHERE id = ?').run(upTo, agentId);
  }

  private onAck(c: Conn, upTo: number): void {
    this.markAcked(c.agentId!, upTo);
  }

  /** Persist + send a durable control→agent frame. Delivered on reconnect if the agent is offline now. */
  sendDurable<T extends DurableControlType>(agentId: string, type: T, payload: DurablePayload<T>): void {
    const db = this.d.db;
    let text = '';
    db.transaction(() => {
      const r = one<{ last_control_seq: number }>(db, 'SELECT last_control_seq FROM agents WHERE id = ?', agentId);
      if (!r) throw new ControlError('not_found', `agent ${agentId} not found`);
      const seq = r.last_control_seq + 1;
      text = this.frame(type, payload, seq);
      const stored = this.d.outboxSecrets ? this.frame(type, this.d.outboxSecrets.persist(type, payload), seq) : text;
      db.prepare('UPDATE agents SET last_control_seq = ? WHERE id = ?').run(seq, agentId);
      db.prepare('INSERT INTO agent_outbox (agent_id, seq, type, message_json, created_at) VALUES (?, ?, ?, ?, ?)').run(
        agentId,
        seq,
        type,
        stored,
        this.now(),
      );
    })();
    const c = this.conns.get(agentId);
    if (c && !c.closed) c.ws.send(text);
  }

  // ------------------------------------------------------------------------------------------- durable inbound

  /** Seq check of a durable frame: false (and acked again) for one already processed; throws on a gap. */
  private isNext(c: Conn, seq: number): boolean {
    const last = one<{ last_agent_seq: number }>(this.d.db, 'SELECT last_agent_seq FROM agents WHERE id = ?', c.agentId!)!.last_agent_seq;
    if (seq <= last) {
      this.send(c, 'ack', { up_to_seq: last });
      return false;
    }
    if (seq !== last + 1) throw new Error(`seq gap: expected ${last + 1}, got ${seq}`);
    return true;
  }

  /** A frame type this build doesn't know: a durable one is acked and dropped, any other ignored. */
  private onUnknownFrame(c: Conn, frame: UnknownAgentFrame): void {
    const agentId = c.agentId!;
    if (frame.seq === undefined) {
      this.log('debug', 'ignored an agent frame of a type this control does not know', { agent_id: agentId, type: frame.type });
      return;
    }
    if (!this.isNext(c, frame.seq)) return;
    this.log('warn', 'dropped a durable agent frame of a type this control does not know', {
      agent_id: agentId,
      type: frame.type,
      seq: frame.seq,
    });
    this.d.db.prepare('UPDATE agents SET last_agent_seq = ? WHERE id = ?').run(frame.seq, agentId);
    this.send(c, 'ack', { up_to_seq: frame.seq });
  }

  private async onDurable(c: Conn, msg: AgentMsg & { seq: number }): Promise<void> {
    const agentId = c.agentId!;
    if (!this.isNext(c, msg.seq)) return;
    // A message about someone else's job is dropped but still acked, so it cannot wedge the agent's outbox.
    let outside: string | null = null;
    try {
      this.scope.durable(agentId, msg);
    } catch (e) {
      if (!(e instanceof ControlError)) throw e;
      outside = e.message;
    }
    if (outside) this.log('warn', 'dropped an agent message outside its own jobs', { agent_id: agentId, type: msg.type, reason: outside });
    else {
      try {
        await this.process(agentId, msg);
        this.d.db.prepare('DELETE FROM dead_frames WHERE agent_id = ? AND seq = ? AND parked_at IS NULL').run(agentId, msg.seq);
      } catch (e) {
        // Closing with 4006 makes the agent resend (decision C9): right for a passing error, a livelock for one that
        // fails every time. Past the limit the frame is parked and acked, and its job fails with the error.
        if (!this.park(agentId, msg, e)) throw e;
      }
    }
    this.received(agentId, msg.seq);
    this.send(c, 'ack', { up_to_seq: msg.seq });
  }

  /** The agent's durable frame `seq` is done: it is not taken again when the agent resends it. */
  private received(agentId: string, seq: number): void {
    this.d.db.prepare('UPDATE agents SET last_agent_seq = ? WHERE id = ?').run(seq, agentId);
  }

  /**
   * Count a failure of a durable frame; true when it is parked now: it failed DEAD_FRAME_MAX_FAILURES times, over at
   * least DEAD_FRAME_MIN_MS (a short outage of the embedder or the disk is waited out, not parked).
   */
  private park(agentId: string, msg: AgentMsg & { seq: number }, e: unknown): boolean {
    const db = this.d.db;
    const now = this.now();
    const error = errorText(e);
    const jobId = frameJobId(db, msg);
    db.prepare(
      `INSERT INTO dead_frames (agent_id, seq, type, job_id, frame_json, error, failures, first_failed_at, last_failed_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT (agent_id, seq) DO UPDATE SET failures = failures + 1, type = excluded.type, job_id = excluded.job_id,
         frame_json = excluded.frame_json, error = excluded.error, last_failed_at = excluded.last_failed_at, parked_at = NULL`,
    ).run(agentId, msg.seq, msg.type, jobId, JSON.stringify(msg), error, now, now);
    const r = one<{ failures: number; first_failed_at: string }>(
      db,
      'SELECT failures, first_failed_at FROM dead_frames WHERE agent_id = ? AND seq = ?',
      agentId,
      msg.seq,
    )!;
    if (r.failures < DEAD_FRAME_MAX_FAILURES || Date.parse(now) - Date.parse(r.first_failed_at) < DEAD_FRAME_MIN_MS) return false;
    db.prepare('UPDATE dead_frames SET parked_at = ? WHERE agent_id = ? AND seq = ?').run(now, agentId, msg.seq);
    const reason = `frame ${msg.type} rejected: ${error}`;
    this.log('error', 'parked a durable agent frame that keeps failing', {
      agent_id: agentId,
      seq: msg.seq,
      type: msg.type,
      job_id: jobId,
      failures: r.failures,
      error,
    });
    if (jobId) {
      try {
        this.d.runs.failJob(jobId, reason);
      } catch (err) {
        this.log('error', 'could not fail the job of a parked frame', { job_id: jobId, error: String(err) });
      }
    }
    return true;
  }

  /** Apply one durable agent message. Every branch is idempotent (re-delivery after a crash is harmless). */
  private async process(agentId: string, msg: AgentMsg): Promise<void> {
    const { runs, store, map, findings, usage, bus } = this.d;
    switch (msg.type) {
      case 'job.accepted':
        return runs.onJobAccepted(agentId, msg.payload.job_id);
      case 'job.rejected':
        this.log('warn', 'agent rejected job', { agent_id: agentId, job_id: msg.payload.job_id, reason: msg.payload.reason });
        return runs.onJobRejected(agentId, msg.payload.job_id, msg.payload.reason);
      case 'job.status':
        return runs.onJobStatus(agentId, msg.payload.job_id, msg.payload.status, msg.payload.detail, msg.payload.infra_error ?? null);
      case 'session.started':
        return runs.onSessionStarted(msg.payload.session);
      case 'session.ended':
        return runs.onSessionEnded(msg.payload);
      case 'observation':
        await map.identify(msg.payload.observation);
        return;
      case 'step': {
        const step = msg.payload.step;
        if (store.putStep(step)) {
          await map.onStep(step);
          bus.publish(step.project_id, { type: 'step.created', step });
        }
        return;
      }
      case 'finding.suspect':
        await findings.storeSuspect(msg.payload.suspect);
        return;
      case 'repro.result':
        await findings.storeReproResult(msg.payload.finding_id, msg.payload.attempt);
        return;
      case 'repro.analysis':
        await findings.flow.onReproAnalysis?.(msg.payload);
        return;
      case 'usage':
        usage.ingest(msg.payload.records);
        return;
      case 'account_limits':
        usage.ingestLimitSample(msg.payload.sample);
        return;
      case 'element.outcome':
        map.recordOutcome(msg.payload.outcome);
        return;
      case 'route.edge_broken':
        map.recordEdgeBroken(msg.payload.edge);
        return;
      case 'action.fact':
        // Stored for the engine before the ack (engine/facts.ts); dropped while no engine is enabled.
        this.d.facts?.take(msg.payload.fact);
        return;
      case 'verify.attempt':
        // An engine replay's attempt: kept for the engine, stored on the finding (engine/verification.ts).
        await findings.flow.onVerifyAttempt?.(msg.payload.attempt);
        return;
      // The records: stored as sent and handed to their modules (ws/records.ts).
      case 'stream.record':
        // Stored and counted as received in one step: a record without an id must not land twice when it is resent.
        return this.records.record(agentId, msg.payload.job_id, msg.payload.record, () => this.received(agentId, msg.seq));
      case 'assignment.result':
        return this.records.assignmentResult(agentId, msg.payload.job_id, msg.payload.result);
      case 'app.health':
        return this.records.appHealth(agentId, msg.payload.job_id, msg.payload.health);
      case 'job.outcome':
        return this.records.jobOutcome(agentId, msg.payload.job_id, msg.payload.outcome);
    }
  }

  // ------------------------------------------------------------------------------------------- RPC

  private async onRpc(c: Conn, requestId: string, method: RpcMethod, rawParams: unknown): Promise<void> {
    const spec = RPC_METHODS[method];
    const jobId = typeof rawParams === 'object' && rawParams && 'job_id' in rawParams ? rawParams.job_id : null;
    const ids = { method, agent_id: c.agentId, job_id: typeof jobId === 'string' ? jobId : null };
    // Every error reply is logged: the agent goes on without the answer, so this line is often the only trace.
    const reply = (error: { code: RpcErrorCode; message: string }) => {
      const internal = error.code === 'internal';
      this.log(internal ? 'error' : 'warn', internal ? 'rpc failed' : 'rpc refused', { ...ids, code: error.code, error: error.message });
      this.send(c, 'rpc.response', { request_id: requestId, ok: false, error });
    };
    // The agent's params: a contract failure here is the agent's mistake.
    const params = spec.params.safeParse(rawParams);
    if (!params.success) return reply({ code: 'invalid_params', message: zodMessage(params.error) });
    let raw: unknown;
    try {
      raw = await this.call(c.agentId!, method, params.data as RpcParams<typeof method>);
    } catch (e) {
      if (e instanceof ControlError) return reply({ code: rpcCode(e.code), message: e.message });
      // A bug: the stack goes to control's log; the agent gets where to find it, not the error text.
      this.log('error', 'rpc failed', {
        ...ids,
        request_id: requestId,
        code: 'internal',
        error: errorMessage(e),
        stack: e instanceof Error ? e.stack : String(e),
      });
      return this.send(c, 'rpc.response', {
        request_id: requestId,
        ok: false,
        error: { code: 'internal', message: `internal error (see control log, rpc ${requestId})` },
      });
    }
    // Control's result: a contract failure here is control's bug, not the agent's.
    const result = spec.result.safeParse(raw);
    if (!result.success) {
      this.log('error', 'rpc result failed its contract schema', { ...ids, error: zodMessage(result.error) });
      return this.send(c, 'rpc.response', {
        request_id: requestId,
        ok: false,
        error: { code: 'internal', message: `control returned an invalid ${method} result` },
      });
    }
    this.send(c, 'rpc.response', { request_id: requestId, ok: true, result: result.data });
  }

  private async call<M extends RpcMethod>(agentId: string, method: M, p: RpcParams<M>): Promise<unknown> {
    this.scope.rpc(agentId, method, p);
    return dispatchRpc(this.rpcHandlers, agentId, method, p);
  }

  // ------------------------------------------------------------------------------------------- liveness

  /** Close and mark offline every agent whose last heartbeat is older than MISSED_HEARTBEATS_OFFLINE intervals. */
  checkHeartbeats(): void {
    const cutoff = this.d.clock.now().getTime() - MISSED_HEARTBEATS_OFFLINE * this.d.heartbeatMs();
    for (const [agentId, c] of this.conns) {
      const r = one<{ last_heartbeat_at: string | null }>(this.d.db, 'SELECT last_heartbeat_at FROM agents WHERE id = ?', agentId);
      if (!r?.last_heartbeat_at || Date.parse(r.last_heartbeat_at) < cutoff) {
        this.conns.delete(agentId);
        this.d.db.prepare("UPDATE agents SET status = 'offline' WHERE id = ?").run(agentId);
        this.log('warn', 'agent offline (missed heartbeats)', { agent_id: agentId, last_heartbeat_at: r?.last_heartbeat_at ?? null });
        this.close(c, 1001, 'missed heartbeats');
        this.d.runs.onAgentOffline(agentId);
      }
    }
  }

  /** For the dev seed / tests: the frames the agent has not acked yet (acked ones are deleted). */
  outbox(agentId: string): { seq: number; type: string; acked: boolean }[] {
    return all<Pick<RowOf<'agent_outbox'>, 'seq' | 'type' | 'acked_at'>>(
      this.d.db,
      'SELECT seq, type, acked_at FROM agent_outbox WHERE agent_id = ? ORDER BY seq',
      agentId,
    ).map((r) => ({
      seq: r.seq,
      type: r.type,
      acked: r.acked_at !== null,
    }));
  }
}

type RpcErrorCode = z.infer<typeof RpcError>['code'];

const zodMessage = (e: ZodError): string => e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');

/** ControlError code → RpcError code; exhaustive, so a new API error code has to be mapped here. */
function rpcCode(code: ControlError['code']): RpcErrorCode {
  switch (code) {
    case 'not_found':
      return 'not_found';
    case 'bad_request':
      return 'invalid_params';
    case 'conflict':
      return 'conflict';
    case 'unavailable':
      return 'unavailable';
    // An agent asking for what its job may not touch: answered like a missing id (the scope checks do the same).
    case 'forbidden':
      return 'not_found';
    case 'unauthorized':
    case 'internal':
      return 'internal';
  }
}

const RESUME_HASH_PREFIX = 'sha256:';

function hashResumeToken(token: string): string {
  return RESUME_HASH_PREFIX + createHash('sha256').update(token).digest('hex');
}

/** Constant-time check of a presented resume token against the stored one (a hash; plain text in rows from before). */
export function resumeTokenMatches(stored: string, presented: string | null): boolean {
  if (!presented) return false;
  const want = Buffer.from(stored.startsWith(RESUME_HASH_PREFIX) ? stored : hashResumeToken(stored));
  const got = Buffer.from(hashResumeToken(presented));
  return want.length === got.length && timingSafeEqual(want, got);
}

/** A durable frame that failed this many times (over at least DEAD_FRAME_MIN_MS) is parked in dead_frames. */
export const DEAD_FRAME_MAX_FAILURES = 5;
export const DEAD_FRAME_MIN_MS = 60_000;

/** The job a durable frame belongs to: a `job_id` in its payload (or one level down), else its session's job. */
function frameJobId(db: Db, msg: AgentMsg): string | null {
  const p = (msg.payload ?? {}) as Record<string, unknown>;
  const nested = Object.values(p).filter((v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v));
  const pick = (key: string) => [p, ...nested].map((o) => o[key]).find((v): v is string => typeof v === 'string') ?? null;
  const job = pick('job_id');
  if (job) return job;
  const session = pick('session_id');
  return session ? (one<{ job_id: string }>(db, 'SELECT job_id FROM sessions WHERE id = ?', session)?.job_id ?? null) : null;
}
