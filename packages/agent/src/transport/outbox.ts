// Durable upstream buffer (decision P4): every durable frame gets a per-agent seq and is written to disk before it
// is sent. Frames stay until control acks them cumulatively, survive a restart, and are resent after a reconnect.
//
// The log is the source of truth; state.json is a cache of it. An unreadable state file is moved aside and rebuilt
// from the log (control's welcome renumbers or acks the rest). On a full disk a small reserve file is given back so a
// job's last status can still be written.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { AgentMessage, type DURABLE_AGENT_MESSAGES, errorMessage, PROTOCOL_VERSION, type RecordAgentFrame } from '@roverqa/shared';
import { diskFullCode, writeFileDurably } from '../util/durable-file.js';
import { ulid } from '../util/ids.js';

/** The durable frames: those every control takes, and the record frames (sent only to a control that lists them). */
export type DurableType = (typeof DURABLE_AGENT_MESSAGES)[number] | RecordAgentFrame;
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

/** The outbox's disk writes (tests swap in a disk that fills up). */
export interface OutboxIo {
  /** Append to the log. */
  append(file: string, data: string): void;
  /** Replace a whole file, durably (state, the compacted log, the reserve). */
  write(file: string, data: string | Uint8Array): void;
  remove(file: string): void;
}

const DISK: OutboxIo = {
  append: (file, data) => appendFileSync(file, data),
  write: writeFileDurably,
  remove: (file) => rmSync(file, { force: true }),
};

/** Room kept back for a job's last status on a full disk. Random bytes, so a compressing filesystem keeps it too. */
const RESERVE_BYTES = 256 * 1024;

const INITIAL: OutboxState = { next_seq: 1, acked_seq: 0, last_control_seq: 0, agent_id: null, resume_token: null };

/** The saved state, or null when the text is not one (torn by a crash, or hand-edited). Unknown fields are kept. */
function readState(text: string): OutboxState | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const s: Record<string, unknown> = { ...INITIAL, ...json };
  const { next_seq, acked_seq, last_control_seq, agent_id, resume_token } = s;
  const seq = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const idOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';
  if (!seq(next_seq) || !seq(acked_seq) || !seq(last_control_seq) || !idOrNull(agent_id) || !idOrNull(resume_token)) return null;
  return { ...s, next_seq, acked_seq, last_control_seq, agent_id, resume_token };
}

export class DurableOutbox {
  private state: OutboxState;
  private frames: { frame: DurableFrame; bytes: number }[] = [];
  private readonly logFile: string;
  private readonly stateFile: string;
  private ackedSinceCompact = 0;

  private readonly reserveFile: string;
  /** The log may end in part of a line that could not be cut off: the next append starts on a new line. */
  private newlineFirst = false;
  /** Saving failed last time (logged once until a save works again). */
  private saveFailed = false;

  constructor(
    readonly dir: string,
    private readonly log: (message: string) => void = () => {},
    private readonly io: OutboxIo = DISK,
  ) {
    mkdirSync(dir, { recursive: true });
    this.logFile = path.join(dir, 'outbox.jsonl');
    this.stateFile = path.join(dir, 'state.json');
    this.reserveFile = path.join(dir, 'reserve');
    const saved = this.loadState();
    this.state = saved ?? { ...INITIAL };
    if (existsSync(this.logFile)) this.loadLog();
    if (!saved && existsSync(this.stateFile)) this.saveState();
    this.ensureReserve();
  }

  /** The saved state; null when there is none, or it was unreadable (then it is moved aside and rebuilt). */
  private loadState(): OutboxState | null {
    if (!existsSync(this.stateFile)) return null;
    const state = readState(readFileSync(this.stateFile, 'utf8'));
    if (state) return state;
    const aside = `${this.stateFile}.corrupt-${Date.now()}`;
    renameSync(this.stateFile, aside);
    this.log(`outbox: ${this.stateFile} was unreadable; moved to ${aside} and rebuilt from ${this.logFile}`);
    return null;
  }

  private loadLog(): void {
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
    if (rewrite && !this.compact()) this.newlineFirst = !text.endsWith('\n');
  }

  get snapshot(): Readonly<OutboxState> {
    return this.state;
  }

  /** Save the state. A failure is logged, not thrown: the state is rebuilt from the log at the next start. */
  private saveState(): void {
    this.tryWrite(this.stateFile, JSON.stringify(this.state));
  }

  private tryWrite(file: string, data: string): boolean {
    try {
      this.io.write(file, data);
      this.saveFailed = false;
      return true;
    } catch (e) {
      if (!this.saveFailed) this.log(`outbox: could not save ${file} (${errorMessage(e)}); the log keeps every frame`);
      this.saveFailed = true;
      return false;
    }
  }

  /** Keep the reserve on disk; when there is no room it is tried again after the next compaction. */
  private ensureReserve(): void {
    if (existsSync(this.reserveFile)) return;
    try {
      this.io.write(this.reserveFile, randomBytes(RESERVE_BYTES));
    } catch {
      this.io.remove(this.reserveFile);
    }
  }

  /**
   * Append a frame's line. On a full disk a job status or outcome gets the reserve's room (the job's last word must
   * reach control); any other frame fails with the reason, and its seq is not used.
   */
  private appendLine(line: string, mayUseReserve: boolean): void {
    try {
      this.io.append(this.logFile, `${this.newlineFirst ? '\n' : ''}${line}\n`);
    } catch (e) {
      const full = diskFullCode(e);
      if (!full) throw e;
      if (!mayUseReserve || !existsSync(this.reserveFile))
        throw new Error(`agent disk full: could not write ${this.logFile} (${full})`, { cause: e });
      this.io.remove(this.reserveFile);
      this.log(`outbox: disk full; gave back the reserve to write a job status to ${this.logFile}`);
      // The failed write may have left part of a line: start on a new one (a blank line is skipped at load).
      this.io.append(this.logFile, `\n${line}\n`);
    }
    this.newlineFirst = false;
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
    // How a job ended is its last word in either form.
    this.appendLine(line, type === 'job.status' || type === 'job.outcome');
    this.state.next_seq++;
    this.frames.push({ frame, bytes: Buffer.byteLength(line) });
    this.saveState();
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
    this.state.acked_seq = lastAgentSeq;
    this.renumber(this.frames);
    // A state saved over a log that still has the old numbers would read those frames as acked at the next start.
    if (this.compact()) this.saveState();
  }

  /**
   * Drop the waiting frames `drop` picks (types the connected control doesn't take) and renumber the rest gaplessly
   * after the acked seq, as control expects. Call after resumeFrom. Returns the dropped frames' types.
   */
  dropWaiting(drop: (frame: DurableFrame) => boolean): string[] {
    const dropped = this.frames.filter((f) => drop(f.frame)).map((f) => f.frame.type);
    if (dropped.length === 0) return [];
    this.renumber(this.frames.filter((f) => !drop(f.frame)));
    // As in resumeFrom: never save a state over a log that still has the old numbers.
    if (this.compact()) this.saveState();
    return dropped;
  }

  /** Keep `frames`, numbered gaplessly after the acked seq. */
  private renumber(frames: typeof this.frames): void {
    let seq = this.state.acked_seq;
    this.frames = frames.map((f) => {
      const frame = { ...f.frame, seq: ++seq } as DurableFrame;
      return { frame, bytes: Buffer.byteLength(JSON.stringify(frame)) };
    });
    this.state.next_seq = seq + 1;
  }

  /** Rewrite the log with only the unacked frames. False when that failed (the old log stays). */
  compact(): boolean {
    if (!this.tryWrite(this.logFile, this.frames.map((f) => `${JSON.stringify(f.frame)}\n`).join(''))) return false;
    this.ackedSinceCompact = 0;
    this.newlineFirst = false;
    this.ensureReserve();
    return true;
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
