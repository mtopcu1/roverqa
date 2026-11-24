// Durable upstream buffer (decision P4): every durable frame gets a per-agent seq and is written to disk before it
// is sent. Frames stay until control acks them cumulatively, survive a restart, and are resent after a reconnect.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AgentMessage, type DURABLE_AGENT_MESSAGES, PROTOCOL_VERSION } from '@roverqa/shared';
import { ulid } from '../util/ids.js';

export type DurableType = (typeof DURABLE_AGENT_MESSAGES)[number];
export type DurableFrame = Extract<AgentMessage, { seq: number }>;
export type PayloadOf<T extends DurableType> = Extract<AgentMessage, { type: T }>['payload'];

export interface OutboxState {
  next_seq: number;
  acked_seq: number;
  /** Highest durable control seq processed (for hello.resume). */
  last_control_seq: number;
  agent_id: string | null;
  resume_token: string | null;
}

const INITIAL: OutboxState = { next_seq: 1, acked_seq: 0, last_control_seq: 0, agent_id: null, resume_token: null };

export class DurableOutbox {
  private state: OutboxState;
  private frames: { frame: DurableFrame; bytes: number }[] = [];
  private readonly logFile: string;
  private readonly stateFile: string;
  private ackedSinceCompact = 0;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.logFile = path.join(dir, 'outbox.jsonl');
    this.stateFile = path.join(dir, 'state.json');
    this.state = existsSync(this.stateFile)
      ? { ...INITIAL, ...(JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<OutboxState>) }
      : { ...INITIAL };
    if (existsSync(this.logFile)) {
      for (const line of readFileSync(this.logFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const frame = JSON.parse(line) as DurableFrame;
          if (frame.seq > this.state.acked_seq) this.frames.push({ frame, bytes: Buffer.byteLength(line) });
          if (frame.seq >= this.state.next_seq) this.state.next_seq = frame.seq + 1;
        } catch {
          // A torn last line after a crash: the frame was never acknowledged as written, drop it.
        }
      }
    }
  }

  get snapshot(): Readonly<OutboxState> {
    return this.state;
  }

  private saveState(): void {
    const tmp = `${this.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state));
    renameSync(tmp, this.stateFile);
  }

  /** Assign the next seq, validate against the protocol schema, append to disk. */
  enqueue<T extends DurableType>(type: T, payload: PayloadOf<T>, now: Date = new Date()): DurableFrame {
    const frame = AgentMessage.parse({
      v: PROTOCOL_VERSION,
      id: `${type}-${ulid(now.getTime())}`,
      ts: now.toISOString(),
      seq: this.state.next_seq,
      type,
      payload,
    }) as DurableFrame;
    const line = JSON.stringify(frame);
    appendFileSync(this.logFile, `${line}\n`);
    this.state.next_seq++;
    this.saveState();
    this.frames.push({ frame, bytes: Buffer.byteLength(line) });
    return frame;
  }

  /** Control stored everything up to `seq`. */
  ack(seq: number): void {
    if (seq <= this.state.acked_seq) return;
    const before = this.frames.length;
    this.state.acked_seq = seq;
    this.frames = this.frames.filter((f) => f.frame.seq > seq);
    this.ackedSinceCompact += before - this.frames.length;
    this.saveState();
    if (this.ackedSinceCompact >= 200 || this.frames.length === 0) this.compact();
  }

  /** Rewrite the log with only the unacked frames. */
  compact(): void {
    const tmp = `${this.logFile}.tmp`;
    writeFileSync(tmp, this.frames.map((f) => `${JSON.stringify(f.frame)}\n`).join(''));
    renameSync(tmp, this.logFile);
    this.ackedSinceCompact = 0;
  }

  /** Unacked frames after `afterSeq`, in seq order. */
  pending(afterSeq = this.state.acked_seq): DurableFrame[] {
    return this.frames.filter((f) => f.frame.seq > afterSeq).map((f) => f.frame);
  }

  get pendingCount(): number {
    return this.frames.length;
  }

  get pendingBytes(): number {
    return this.frames.reduce((a, f) => a + f.bytes, 0);
  }

  setControlSeq(seq: number): void {
    if (seq > this.state.last_control_seq) {
      this.state.last_control_seq = seq;
      this.saveState();
    }
  }

  setIdentity(agentId: string, resumeToken: string): void {
    this.state.agent_id = agentId;
    this.state.resume_token = resumeToken;
    this.saveState();
  }
}
