// In-process mock of control for tests and the local smoke run: agent WebSocket (hello/welcome, durable seq/ack,
// RPC), blob PUTs and /api/v1/health. Every frame the agent sends is validated against the shared schemas.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AGENT_WS_PATH,
  AgentMessage,
  ControlMessage,
  DURABLE_AGENT_MESSAGES,
  type JobAssignment,
  OPTIONAL_AGENT_FRAMES,
  PROTOCOL_VERSION,
  RECORD_AGENT_FRAMES,
  RPC_METHODS,
  type RpcMethod,
} from '@roverqa/shared';
import { type WebSocket, WebSocketServer } from 'ws';

type Frame = AgentMessage;
type RpcImpl = (params: unknown) => unknown | Promise<unknown>;

export interface MockControlOptions {
  token?: string;
  autoAck?: boolean;
  heartbeatMs?: number;
  rpc?: Partial<Record<RpcMethod, RpcImpl>>;
  log?: (m: string) => void;
  /** `welcome.accepted_frames`. Default: every durable type. */
  acceptedFrames?: readonly string[];
  /**
   * Act like a control from before `accepted_frames`: no list in welcome, and a frame added since
   * (OPTIONAL_AGENT_FRAMES) fails its parse and closes the connection with 4006, as such a control does.
   */
  legacy?: boolean;
}

export class MockControl {
  readonly token: string;
  private http!: Server;
  private wss!: WebSocketServer;
  private socket: WebSocket | null = null;
  /** Durable frames stored, by seq (deduped). */
  readonly stored = new Map<number, Frame>();
  readonly received: Frame[] = [];
  readonly invalid: string[] = [];
  readonly blobs = new Map<string, Buffer>();
  readonly hellos: Extract<Frame, { type: 'hello' }>[] = [];
  /** Acks the agent sent for control's durable frames. */
  readonly agentAcks: number[] = [];
  autoAck: boolean;
  /** Close with 4006 (protocol error, like control when storing fails) whenever this durable seq arrives. */
  rejectSeq: number | null = null;
  rpc: Partial<Record<RpcMethod, RpcImpl>>;
  private controlSeq = 0;
  private readonly outbound: Extract<ControlMessage, { seq: number }>[] = [];
  private waiters: { pred: () => boolean; resolve: () => void }[] = [];
  url = '';

  constructor(private readonly opts: MockControlOptions = {}) {
    this.token = opts.token ?? 'test-token';
    this.autoAck = opts.autoAck ?? true;
    this.rpc = opts.rpc ?? {};
  }

  async start(): Promise<this> {
    this.http = createServer((req, res) => void this.onHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.http.on('upgrade', (req, sock, head) => {
      if (req.url !== AGENT_WS_PATH || req.headers.authorization !== `Bearer ${this.token}`) {
        // Accept then close with 4001 so the client sees the code (as control does after a bad token).
        this.wss.handleUpgrade(req, sock, head, (ws) => ws.close(4001, 'bad token'));
        return;
      }
      this.wss.handleUpgrade(req, sock, head, (ws) => this.onSocket(ws));
    });
    await new Promise<void>((r) => this.http.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
    return this;
  }

  private async onHttp(req: IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/api/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    const m = req.url?.match(/^\/api\/v1\/agent\/blobs\/([0-9a-f]{64})$/);
    if (req.method === 'PUT' && m) {
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      this.blobs.set(m[1]!, Buffer.concat(chunks));
      res.writeHead(204).end();
      this.check();
      return;
    }
    res.writeHead(404).end();
  }

  private send(ws: WebSocket, frame: ControlMessage): void {
    ws.send(JSON.stringify(ControlMessage.parse(frame)));
  }

  private base() {
    return { v: PROTOCOL_VERSION as 1, id: `c-${Math.random().toString(36).slice(2)}`, ts: new Date().toISOString() };
  }

  get lastAgentSeq(): number {
    let s = 0;
    for (const k of this.stored.keys()) s = Math.max(s, k);
    return s;
  }

  private onSocket(ws: WebSocket): void {
    this.socket = ws;
    ws.on('message', async (data) => {
      let frame: Frame;
      try {
        frame = AgentMessage.parse(JSON.parse(String(data)));
      } catch (e) {
        this.invalid.push((e as Error).message);
        return;
      }
      this.received.push(frame);
      if (this.opts.legacy && (OPTIONAL_AGENT_FRAMES as readonly string[]).includes(frame.type)) {
        this.invalid.push(`legacy control can't parse ${frame.type}`);
        ws.close(4006, 'protocol error');
        return;
      }
      if (frame.type === 'hello') {
        this.hellos.push(frame);
        this.send(ws, {
          ...this.base(),
          type: 'welcome',
          payload: {
            protocol_version: PROTOCOL_VERSION,
            agent_id: 'agt_mock0001',
            connection_id: `conn-${this.hellos.length}`,
            resume_token: `rt-${this.hellos.length}`,
            heartbeat_interval_ms: this.opts.heartbeatMs ?? 15_000,
            last_agent_seq: this.lastAgentSeq,
            server_time: new Date().toISOString(),
            ...(this.opts.legacy ? {} : { accepted_frames: [...(this.opts.acceptedFrames ?? DURABLE_AGENT_MESSAGES)] }),
          },
        });
        // Resend control's unacked durable frames after the agent's last processed one.
        const last = frame.payload.resume.last_control_seq;
        for (const f of this.outbound) if (f.seq > last) this.send(ws, f);
      } else if (frame.type === 'ack') {
        this.agentAcks.push(frame.payload.up_to_seq);
      } else if (frame.type === 'heartbeat') {
        this.send(ws, { ...this.base(), type: 'heartbeat.ack', payload: { server_time: new Date().toISOString() } });
      } else if (frame.type === 'rpc.request') {
        const { request_id, method, params } = frame.payload;
        const impl = this.rpc[method];
        try {
          RPC_METHODS[method].params.parse(params);
          if (!impl) throw Object.assign(new Error(`no mock for ${method}`), { code: 'unavailable' });
          const result = RPC_METHODS[method].result.parse(await impl(params));
          this.send(ws, { ...this.base(), type: 'rpc.response', payload: { request_id, ok: true, result } });
        } catch (e) {
          const code = (e as { code?: string }).code === 'unavailable' ? 'unavailable' : 'invalid_params';
          this.send(ws, {
            ...this.base(),
            type: 'rpc.response',
            payload: { request_id, ok: false, error: { code, message: (e as Error).message } },
          });
        }
      } else if (([...DURABLE_AGENT_MESSAGES, ...RECORD_AGENT_FRAMES] as readonly string[]).includes(frame.type)) {
        const seq = (frame as { seq: number }).seq;
        if (seq === this.rejectSeq) {
          ws.close(4006, 'protocol error');
          return;
        }
        if (!this.stored.has(seq)) this.stored.set(seq, frame);
        if (this.autoAck) this.send(ws, { ...this.base(), type: 'ack', payload: { up_to_seq: this.lastAgentSeq } });
      }
      this.check();
    });
    ws.on('close', () => {
      if (this.socket === ws) this.socket = null;
      this.check();
    });
    this.check();
  }

  /** Push a durable control frame (job.assign, job.stop, ...). */
  pushDurable(frame: Omit<Extract<ControlMessage, { seq: number }>, 'v' | 'id' | 'ts' | 'seq'>): number {
    const full = { ...this.base(), seq: ++this.controlSeq, ...frame } as Extract<ControlMessage, { seq: number }>;
    this.outbound.push(full);
    if (this.socket) this.send(this.socket, full);
    return full.seq;
  }

  assignJob(assignment: JobAssignment): number {
    return this.pushDurable({ type: 'job.assign', payload: assignment });
  }

  ackNow(): void {
    if (this.socket) this.send(this.socket, { ...this.base(), type: 'ack', payload: { up_to_seq: this.lastAgentSeq } });
  }

  /** Simulate a network drop. */
  dropConnection(): void {
    this.socket?.terminate();
    this.socket = null;
  }

  get connected(): boolean {
    return this.socket !== null;
  }

  durable<T extends Frame['type']>(type: T): Extract<Frame, { type: T }>[] {
    return [...this.stored.values()].filter((f) => f.type === type) as Extract<Frame, { type: T }>[];
  }

  /** Resolve when `pred` becomes true (checked on every event; no polling sleeps). */
  waitFor(pred: () => boolean, timeoutMs = 10_000): Promise<void> {
    if (pred()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('MockControl.waitFor timed out')), timeoutMs);
      this.waiters.push({
        pred,
        resolve: () => {
          clearTimeout(t);
          resolve();
        },
      });
    });
  }

  private check(): void {
    const still: typeof this.waiters = [];
    for (const w of this.waiters) (w.pred() ? w.resolve : () => still.push(w))();
    this.waiters = still;
  }

  async stop(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}

/** A tiny in-memory screen matcher for the mock: exact canonical text → same screen. */
export function memoryMatcher() {
  const screens = new Map<string, { screen_id: string; name: string; visits: number; canonical: string; area: string; kind: string }>();
  let n = 0;
  return {
    screens,
    identify: (params: unknown) => {
      const { observation } = params as {
        observation: { canonical_text: string; description: { app_area: string; screen_kind: string; title: string | null } };
      };
      const key = observation.canonical_text;
      let s = screens.get(key);
      const isNew = !s;
      if (!s) {
        n++;
        s = {
          screen_id: `scr_mock${String(n).padStart(4, '0')}`,
          name: `${observation.description.app_area} › ${observation.description.title ?? observation.description.screen_kind}`,
          visits: 0,
          canonical: key,
          area: observation.description.app_area,
          kind: observation.description.screen_kind,
        };
        screens.set(key, s);
      }
      s.visits++;
      return {
        outcome: isNew ? 'new' : 'matched',
        screen: { screen_id: s.screen_id, name: s.name, visits: s.visits },
        similarity: isNew ? null : 1,
        candidates: [],
        unexpected: false,
      };
    },
  };
}
