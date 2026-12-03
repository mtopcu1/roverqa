// WebSocket client to control (docs/reference/architecture.md "Agent ↔ control protocol").
// hello → welcome/reject, heartbeats, cumulative acks both ways, resume after a disconnect, RPC with timeouts.
import { EventEmitter } from 'node:events';
import {
  AGENT_WS_PATH,
  type AgentConfig,
  type AgentMessage,
  AgentMessage as AgentMessageSchema,
  ASSIGNMENT_REQUEST_FRAME,
  type Assignment,
  boundedMs,
  buildInfo,
  CloseCode,
  ControlMessage,
  controlAccepts,
  DURABLE_CONTROL_MESSAGES,
  errorMessage,
  HEARTBEAT_MAX_MS,
  HEARTBEAT_MIN_MS,
  PROTOCOL_VERSION,
  type ReproProgress,
  RPC_METHODS,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from '@roverqa/shared';
import WebSocket from 'ws';
import { ulid } from '../util/ids.js';
import type { DurableOutbox, DurableType, PayloadOf } from './outbox.js';

/** The version this agent was built with (`1.2.3 (abc1234)`, or `dev`): sent in hello, shown under Agents. */
export const AGENT_VERSION = buildInfo(process.env).label;

export type HeartbeatPayload = Extract<AgentMessage, { type: 'heartbeat' }>['payload'];
type ControlFrame = ControlMessage;
export type DurableControlFrame = Extract<ControlFrame, { seq: number }>;

/** Close codes that reconnecting can't fix: a bad or revoked token, an unsupported protocol version. */
export const FATAL_CLOSE_CODES: readonly number[] = [CloseCode.badToken, CloseCode.versionUnsupported, CloseCode.revoked];

export class OfflineError extends Error {
  constructor(message = 'control is unreachable') {
    super(message);
    this.name = 'OfflineError';
  }
}

export class RpcFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RpcFailure';
  }
}

/** Build the first frame an agent sends after the WebSocket opens (protocol handshake). */
export function buildHello(
  config: Pick<AgentConfig, 'name' | 'platform'>,
  state: { agentId: string | null; resumeToken: string | null; lastControlSeq: number; pendingUpstream: number },
  now: Date = new Date(),
  versions: { midscene?: string; claude?: string | null } = {},
): Extract<AgentMessage, { type: 'hello' }> {
  const msg = {
    v: PROTOCOL_VERSION,
    id: `hello-${ulid(now.getTime())}`,
    ts: now.toISOString(),
    type: 'hello' as const,
    payload: {
      protocol_version: PROTOCOL_VERSION,
      agent_id: state.agentId,
      agent_name: config.name,
      agent_version: AGENT_VERSION,
      platform: config.platform,
      capabilities: {
        max_viewport: { width: 1920, height: 1080 },
        midscene_version: versions.midscene ?? 'unknown',
        claude_cli_version: versions.claude ?? null,
      },
      resume: {
        resume_token: state.resumeToken,
        last_control_seq: state.lastControlSeq,
        pending_upstream: state.pendingUpstream,
      },
    },
  };
  return AgentMessageSchema.parse(msg) as Extract<AgentMessage, { type: 'hello' }>;
}

export function wsUrlFor(controlUrl: string): string {
  const u = new URL(controlUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = AGENT_WS_PATH;
  return u.toString();
}

export interface ControlClientOptions {
  controlUrl: string;
  token: string;
  name: string;
  platform: AgentConfig['platform'];
  outbox: DurableOutbox;
  heartbeat: () => HeartbeatPayload;
  versions?: { midscene?: string; claude?: string | null };
  /** Reconnect backoff in ms (doubles up to max). Tests pass 0 to disable reconnecting. */
  reconnect?: { initialMs: number; maxMs: number } | null;
  rpcTimeoutMs?: number;
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

/**
 * Events: `welcome` (payload), `rejected` (payload), `durable` (frame, already deduped by seq), `connected`,
 * `disconnected` (code), `fatal` ({ code, reason }: a close in FATAL_CLOSE_CODES; the client does not reconnect).
 */
export class ControlClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private welcomed = false;
  private stopped = false;
  private hbTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private backoff: number;
  /** The highest seq control has acked. The backoff resets only when this moves (or nothing is pending). */
  private ackedSeq = 0;
  /**
   * The durable frame types the last welcome listed (`accepted_frames`); null = a control from before the list;
   * undefined = no welcome yet (frames are buffered, and the next welcome drops what control won't take).
   */
  private accepted: readonly string[] | null | undefined = undefined;
  /** Control's last `reject` message: the reason a fatal close gives. */
  private rejection: string | null = null;
  private readonly rpcs = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** The assignment requests control has not answered yet, by request id. */
  private readonly offers = new Map<
    string,
    { resolve: (a: Assignment | null) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(private readonly opts: ControlClientOptions) {
    super();
    this.backoff = opts.reconnect?.initialMs ?? 1000;
  }

  get online(): boolean {
    return this.welcomed && this.ws?.readyState === WebSocket.OPEN;
  }

  private log(level: 'info' | 'warn' | 'error', msg: string): void {
    this.opts.log?.(level, msg);
  }

  /** Open the socket. Resolves on welcome, rejects on reject/close before welcome. */
  connect(): Promise<void> {
    this.stopped = false;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrlFor(this.opts.controlUrl), { headers: { authorization: `Bearer ${this.opts.token}` } });
      this.ws = ws;
      let settled = false;
      ws.on('open', () => {
        const o = this.opts.outbox.snapshot;
        this.sendRaw(
          buildHello(
            { name: this.opts.name, platform: this.opts.platform },
            {
              agentId: o.agent_id,
              resumeToken: o.resume_token,
              lastControlSeq: o.last_control_seq,
              pendingUpstream: this.opts.outbox.pendingCount,
            },
            new Date(),
            this.opts.versions,
          ),
        );
      });
      ws.on('message', (data) => {
        let frame: ControlFrame;
        try {
          frame = ControlMessage.parse(JSON.parse(String(data)));
        } catch (e) {
          this.log('warn', `dropping invalid control frame: ${errorMessage(e).slice(0, 200)}`);
          return;
        }
        if (frame.type === 'welcome' && !settled) {
          settled = true;
          resolve();
        }
        if (frame.type === 'reject' && !settled) {
          settled = true;
          reject(new Error(`control rejected the agent: ${frame.payload.code}: ${frame.payload.message}`));
        }
        this.onFrame(frame);
      });
      ws.on('close', (code, reason) => {
        this.welcomed = false;
        this.stopHeartbeat();
        for (const waiting of [this.rpcs, this.offers]) {
          for (const [id, p] of waiting) {
            clearTimeout(p.timer);
            p.reject(new OfflineError('connection closed'));
            waiting.delete(id);
          }
        }
        this.emit('disconnected', code);
        if (!settled) {
          settled = true;
          reject(new OfflineError(`connection closed (${code})`));
        }
        if (this.stopped) return;
        // 4001 bad token, 4002 version, 4005 revoked: reconnecting won't help, so the owner ends the process.
        if (FATAL_CLOSE_CODES.includes(code)) this.emit('fatal', { code, reason: this.rejection ?? (String(reason) || `close ${code}`) });
        else this.scheduleReconnect();
      });
      ws.on('error', (e) => this.log('warn', `control socket: ${e.message}`));
    });
  }

  private resetBackoff(): void {
    this.backoff = this.opts.reconnect?.initialMs ?? 1000;
  }

  /** Control acked up to `seq`: when that is further than before, the connection works again. */
  private progress(seq: number): void {
    if (seq <= this.ackedSeq) return;
    this.ackedSeq = seq;
    this.resetBackoff();
  }

  private scheduleReconnect(): void {
    const r = this.opts.reconnect;
    if (r === null || this.reconnectTimer) return;
    const delay = this.backoff;
    this.backoff = Math.min(r?.maxMs ?? 30_000, Math.max(1, this.backoff * 2));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((e) => this.log('warn', `reconnect failed: ${errorMessage(e)}`));
    }, delay);
  }

  private onFrame(frame: ControlFrame): void {
    switch (frame.type) {
      case 'welcome': {
        this.welcomed = true;
        this.opts.outbox.setIdentity(frame.payload.agent_id, frame.payload.resume_token);
        // Everything control already stored is acked (and a wiped buffer renumbered after it); resend the rest in seq order.
        this.opts.outbox.resumeFrom(frame.payload.last_agent_seq);
        // A frame type this control doesn't take (an older control) would close the connection on every resend.
        this.accepted = frame.payload.accepted_frames ?? null;
        const dropped = this.opts.outbox.dropWaiting((f) => !controlAccepts(f.type, this.accepted));
        if (dropped.length > 0)
          this.log('warn', `control does not take ${[...new Set(dropped)].join(', ')} frames: dropped ${dropped.length} waiting`);
        const pending = this.opts.outbox.pending(frame.payload.last_agent_seq);
        // A welcome alone is no progress: control may close again on the same frame (4006). Reset the backoff only
        // when control stored something new, or there is nothing to resend.
        if (pending.length === 0) this.resetBackoff();
        this.progress(frame.payload.last_agent_seq);
        for (const f of pending) this.sendRaw(f);
        this.startHeartbeat(frame.payload.heartbeat_interval_ms);
        this.emit('welcome', frame.payload);
        this.emit('connected');
        return;
      }
      case 'reject':
        this.rejection = `${frame.payload.code}: ${frame.payload.message}`;
        this.emit('rejected', frame.payload);
        return;
      case 'ack':
        this.opts.outbox.ack(frame.payload.up_to_seq);
        this.progress(frame.payload.up_to_seq);
        return;
      case 'heartbeat.ack':
        return;
      case 'rpc.response': {
        const p = this.rpcs.get(frame.payload.request_id);
        if (!p) return;
        clearTimeout(p.timer);
        this.rpcs.delete(frame.payload.request_id);
        if (frame.payload.ok) p.resolve(frame.payload.result);
        else p.reject(new RpcFailure(frame.payload.error.code, frame.payload.error.message));
        return;
      }
      case 'assignment.offer': {
        const p = this.offers.get(frame.payload.request_id);
        if (!p) return;
        clearTimeout(p.timer);
        this.offers.delete(frame.payload.request_id);
        p.resolve(frame.payload.assignment ?? null);
        return;
      }
      default: {
        if (!(DURABLE_CONTROL_MESSAGES as readonly string[]).includes(frame.type)) return;
        const d = frame as DurableControlFrame;
        const last = this.opts.outbox.snapshot.last_control_seq;
        if (d.seq > last) {
          this.opts.outbox.setControlSeq(d.seq);
          this.emit('durable', d);
        }
        // Ack (again) so control can drop it, even when it was a resend we had already processed.
        this.sendRaw({
          v: PROTOCOL_VERSION,
          id: `ack-${ulid()}`,
          ts: new Date().toISOString(),
          type: 'ack',
          payload: { up_to_seq: Math.max(d.seq, last) },
        });
      }
    }
  }

  private startHeartbeat(ms: number): void {
    this.stopHeartbeat();
    this.hbTimer = setInterval(() => this.sendHeartbeat(), boundedMs(ms, HEARTBEAT_MIN_MS, HEARTBEAT_MAX_MS));
    this.hbTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.hbTimer = null;
  }

  sendHeartbeat(): void {
    if (!this.online) return;
    this.sendRaw({
      v: PROTOCOL_VERSION,
      id: `hb-${ulid()}`,
      ts: new Date().toISOString(),
      type: 'heartbeat',
      payload: this.opts.heartbeat(),
    });
  }

  private sendRaw(frame: AgentMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }

  /**
   * Buffer a durable frame on disk and send it now if online. Returns its seq, or null when the frame is one the
   * connected control doesn't take (`welcome.accepted_frames`): it is dropped, not buffered.
   */
  sendDurable<T extends DurableType>(type: T, payload: PayloadOf<T>): number | null {
    if (this.accepted !== undefined && !controlAccepts(type, this.accepted)) return null;
    const frame = this.opts.outbox.enqueue(type, payload);
    if (this.online) this.sendRaw(frame);
    return frame.seq;
  }

  /** Best-effort log line to control (not durable). */
  sendLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, jobId: string | null): void {
    if (!this.online) return;
    this.sendRaw({
      v: PROTOCOL_VERSION,
      id: `log-${ulid()}`,
      ts: new Date().toISOString(),
      type: 'log',
      payload: { level, message, job_id: jobId },
    });
  }

  /** Live repro progress (not durable: a lost one is replaced by the next). */
  sendProgress(progress: ReproProgress): void {
    if (!this.online) return;
    this.sendRaw({
      v: PROTOCOL_VERSION,
      id: `progress-${ulid()}`,
      ts: new Date().toISOString(),
      type: 'repro.progress',
      payload: progress,
    });
  }

  /** Live memory query. Throws OfflineError when control is unreachable (callers degrade, decision P6). */
  async rpc<M extends RpcMethod>(method: M, params: RpcParams<M>, timeoutMs = this.opts.rpcTimeoutMs ?? 15_000): Promise<RpcResult<M>> {
    if (!this.online) throw new OfflineError();
    const def = RPC_METHODS[method];
    // A method this contract version doesn't register (yet): degrade like offline (callers fall back).
    if (!def) throw new OfflineError(`rpc ${method} is not in this contract version`);
    const checked = def.params.parse(params);
    const requestId = `rpc-${ulid()}`;
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rpcs.delete(requestId);
        reject(new OfflineError(`rpc ${method} timed out`));
      }, timeoutMs);
      this.rpcs.set(requestId, { resolve, reject, timer });
      this.sendRaw({
        v: PROTOCOL_VERSION,
        id: requestId,
        ts: new Date().toISOString(),
        type: 'rpc.request',
        payload: { request_id: requestId, method, params: checked },
      });
    });
    return def.result.parse(result) as RpcResult<M>;
  }

  /**
   * The job's next assignment: asks with `assignment.request` and waits for the `assignment.offer` under the same
   * request id. Null: control has none for the job right now. Not durable: a request lost with the connection is
   * asked again by the caller, and control offers the same open assignment again. Throws OfflineError when control is
   * unreachable, does not answer in time, or is one that does not take the request.
   */
  async nextAssignment(jobId: string, timeoutMs = this.opts.rpcTimeoutMs ?? 15_000): Promise<Assignment | null> {
    if (!this.online) throw new OfflineError();
    if (!controlAccepts(ASSIGNMENT_REQUEST_FRAME, this.accepted)) throw new OfflineError('this control hands out no assignments');
    const requestId = `asg-${ulid()}`;
    return new Promise<Assignment | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.offers.delete(requestId);
        reject(new OfflineError('assignment request timed out'));
      }, timeoutMs);
      this.offers.set(requestId, { resolve, reject, timer });
      this.sendRaw({
        v: PROTOCOL_VERSION,
        id: requestId,
        ts: new Date().toISOString(),
        type: ASSIGNMENT_REQUEST_FRAME,
        payload: { request_id: requestId, job_id: jobId },
      });
    });
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close(1000);
    });
  }
}
