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

  constructor(
    readonly dir: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    mkdirSync(dir, { recursive: true });
    this.logFile = path.join(dir, 'outbox.jsonl');
    this.stateFile = path.join(dir, 'state.json');
    this.state = existsSync(this.stateFile)
      ? { ...INITIAL, ...(JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<OutboxState>) }
      : { ...INITIAL };
    if (existsSync(this.logFile)) {
      const text = readFileSync(this.logFile, 'utf8');
      // A file that doesn't end in a newline would glue the next append onto its last line.
      let rewrite = text.length > 0 && !text.endsWith('\n');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const json: unknown = JSON.parse(line);
          const seq = (json as { seq?: unknown } | null)?.seq;
          // Never hand out a seq again, even one whose frame is dropped below.
          if (typeof seq === 'number' && seq >= this.state.next_seq) this.state.next_seq = seq + 1;
          // Replayed frames are checked like new ones: a line that is JSON but not a protocol frame would make control
          // reject it on every reconnect.
          const parsed = AgentMessage.safeParse(json);
          if (!parsed.success || !('seq' in parsed.data)) {
            this.log(`outbox: dropped a line that is not a valid protocol frame (${Buffer.byteLength(line)} bytes) from ${this.logFile}`);
            rewrite = true;
            continue;
          }
          const frame = parsed.data as DurableFrame;
          if (frame.seq > this.state.acked_seq) this.frames.push({ frame, bytes: Buffer.byteLength(line) });
        } catch {
          // A torn line after a crash: the frame was never acknowledged as written, so it is dropped.
          this.log(`outbox: dropped an unreadable line (${Buffer.byteLength(line)} bytes) from ${this.logFile}`);
          rewrite = true;
        }
      }
      // Rewrite the log from the frames that parsed, so the torn bytes are gone before the next append.
      if (rewrite) this.compact();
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

  /**
   * Resume after a welcome: control has stored every frame up to `lastAgentSeq`. When that is at or past our next
   * seq, our buffer was wiped (or replaced) under the same agent identity, and control would take our new frames for
   * old ones and drop them. Renumber the waiting frames to follow control's last seq instead.
   */
  resumeFrom(lastAgentSeq: number): void {
    if (lastAgentSeq < this.state.next_seq) {
      this.ack(lastAgentSeq);
      return;
    }
    this.log(
      `outbox: control already has seq ${lastAgentSeq} but this buffer only reached seq ${this.state.next_seq - 1}; ` +
        `${this.frames.length} waiting frame(s) renumbered from seq ${lastAgentSeq + 1}`,
    );
    let seq = lastAgentSeq;
    this.frames = this.frames.map((f) => {
      const frame = { ...f.frame, seq: ++seq } as DurableFrame;
      return { frame, bytes: Buffer.byteLength(JSON.stringify(frame)) };
    });
    this.state.acked_seq = lastAgentSeq;
    this.state.next_seq = seq + 1;
    this.compact();
    this.saveState();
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
