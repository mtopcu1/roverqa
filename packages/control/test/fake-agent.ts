// Scripted fake agent: speaks the real protocol (shared/src/protocol.ts) against a running control. It keeps its own
// durable outbox like the real agent (resend after reconnect from welcome.last_agent_seq) and tracks the highest
// durable control seq it processed (sent back in hello.resume). Everything is event-driven: no sleeps.
import {
  AGENT_WS_PATH,
  type AgentMessage,
  ControlMessage,
  type DURABLE_AGENT_MESSAGES,
  PROTOCOL_VERSION,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from '@roverqa/shared';
import WebSocket from 'ws';

type Durable = (typeof DURABLE_AGENT_MESSAGES)[number];
type PayloadOf<T extends AgentMessage['type']> = Extract<AgentMessage, { type: T }>['payload'];
type Ctl = ControlMessage;

let n = 0;
const fid = () => `f${Date.now().toString(36)}${(n++).toString(36)}`;

export interface FakeAgentOptions {
  url: string;
  token: string;
  name?: string;
  protocolVersion?: number;
  /** Don't ack control's durable frames automatically. */
  manualAck?: boolean;
}

export class FakeAgent {
  agentId: string | null = null;
  /** Resume token from the last welcome; sent back in hello.resume like the real agent. */
  resumeToken: string | null = null;
  ws: WebSocket | null = null;
  /** Every control frame received, in order (across connections). */
  received: Ctl[] = [];
  /** Highest durable control seq processed. */
  lastControlSeq = 0;
  /** Durable frames not yet acked by control. */
  outbox: { seq: number; type: Durable; payload: unknown }[] = [];
  nextSeq = 1;
  ackedUpTo = 0;
  /** While true, acks from control are ignored (simulates acks lost on the wire). */
  dropAcks = false;
  closeCode: number | null = null;
  private waiters: { pred: (m: Ctl) => boolean; resolve: (m: Ctl) => void }[] = [];
  private closeWaiters: ((code: number) => void)[] = [];

  constructor(private o: FakeAgentOptions) {}

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Open the socket and send hello. Resolves with welcome or reject. */
  async connect(): Promise<Ctl> {
    this.closeCode = null;
    const ws = new WebSocket(this.o.url.replace(/^http/, 'ws') + AGENT_WS_PATH, { headers: { authorization: `Bearer ${this.o.token}` } });
    this.ws = ws;
    ws.on('message', (d) => this.onMessage(JSON.parse(d.toString())));
    ws.on('close', (code) => {
      this.closeCode = code;
      for (const w of this.closeWaiters.splice(0)) w(code);
    });
    ws.on('error', () => {});
    const since = this.received.length;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('close', (code) => reject(new Error(`closed before open: ${code}`)));
    });
    const reply = this.waitFor((m) => m.type === 'welcome' || m.type === 'reject', { since });
    this.sendRaw('hello', {
      protocol_version: this.o.protocolVersion ?? PROTOCOL_VERSION,
      agent_id: this.agentId,
      agent_name: this.o.name ?? 'fake-agent',
      agent_version: '0.0.0-test',
      platform: 'linux-container',
      capabilities: { max_viewport: { width: 1920, height: 1080 }, midscene_version: 'test', claude_cli_version: null },
      resume: { resume_token: this.resumeToken, last_control_seq: this.lastControlSeq, pending_upstream: this.outbox.length },
    });
    const m = await reply;
    if (m.type === 'welcome') {
      this.agentId = m.payload.agent_id;
      this.resumeToken = m.payload.resume_token;
      this.onAck(m.payload.last_agent_seq);
      for (const f of [...this.outbox]) this.sendRaw(f.type, f.payload, f.seq);
    }
    return m;
  }

  private onMessage(raw: unknown) {
    const m = ControlMessage.parse(raw);
    this.received.push(m);
    if (m.type === 'ack' && !this.dropAcks) this.onAck(m.payload.up_to_seq);
    if ('seq' in m && typeof m.seq === 'number') {
      if (m.seq > this.lastControlSeq) this.lastControlSeq = m.seq;
      if (!this.o.manualAck) this.ack();
    }
    for (const w of [...this.waiters]) {
      if (w.pred(m)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(m);
      }
    }
  }

  private onAck(upTo: number) {
    this.ackedUpTo = Math.max(this.ackedUpTo, upTo);
    this.outbox = this.outbox.filter((f) => f.seq > upTo);
  }

  ack(): void {
    this.sendRaw('ack', { up_to_seq: this.lastControlSeq });
  }

  sendRaw(type: string, payload: unknown, seq?: number, v = PROTOCOL_VERSION): void {
    if (!this.connected) return;
    this.ws!.send(JSON.stringify({ v, id: fid(), ts: new Date().toISOString(), type, payload, ...(seq ? { seq } : {}) }));
  }

  /** Queue a durable frame (sent now if connected, else on the next connect). Returns its seq. */
  durable<T extends Durable>(type: T, payload: PayloadOf<T>): number {
    const seq = this.nextSeq++;
    this.outbox.push({ seq, type, payload });
    this.sendRaw(type, payload, seq);
    return seq;
  }

  /** Wait until control has acked everything up to `seq`. */
  async acked(seq: number): Promise<void> {
    if (this.ackedUpTo >= seq) return;
    await this.waitFor((m) => m.type === 'ack' && m.payload.up_to_seq >= seq);
  }

  waitFor(pred: (m: Ctl) => boolean, opts: { includePast?: boolean; since?: number } = {}): Promise<Ctl> {
    if (opts.includePast || opts.since !== undefined) {
      const hit = this.received.slice(opts.since ?? 0).find(pred);
      if (hit) return Promise.resolve(hit);
    }
    return new Promise((resolve) => this.waiters.push({ pred, resolve }));
  }

  waitClose(): Promise<number> {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode);
    return new Promise((r) => this.closeWaiters.push(r));
  }

  async rpc<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    const request_id = fid();
    const reply = this.waitFor((m) => m.type === 'rpc.response' && m.payload.request_id === request_id);
    this.sendRaw('rpc.request', { request_id, method, params });
    const m = (await reply) as Extract<Ctl, { type: 'rpc.response' }>;
    if (!m.payload.ok) throw Object.assign(new Error(m.payload.error.message), { code: m.payload.error.code });
    return m.payload.result as RpcResult<M>;
  }

  heartbeat(status: PayloadOf<'heartbeat'>['status'] = 'idle'): Promise<Ctl> {
    const r = this.waitFor((m) => m.type === 'heartbeat.ack');
    this.sendRaw('heartbeat', {
      status,
      job_id: null,
      session_id: null,
      last_step_seq: null,
      context_tokens: null,
      buffered_messages: this.outbox.length,
      buffered_bytes: 0,
      vision: null,
    });
    return r;
  }

  /** Drop the connection without a close handshake (network loss). */
  async kill(): Promise<void> {
    const ws = this.ws;
    if (!ws) return;
    const closed = this.waitClose();
    ws.terminate();
    await closed;
  }

  async close(): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState === WebSocket.CLOSED) return;
    const closed = this.waitClose();
    ws.close(1000);
    await closed;
  }

  /** PUT a blob over HTTP with the agent token. */
  async putBlob(sha: string, data: Buffer, mime = 'image/png'): Promise<Response> {
    return fetch(`${this.o.url}/api/v1/agent/blobs/${sha}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${this.o.token}`, 'content-type': mime },
      body: new Uint8Array(data),
    });
  }
}
