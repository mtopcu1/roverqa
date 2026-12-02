// The records on their way to control (docs/reference/engine-contract.md): every record of a stream is one durable
// `stream.record` frame. The outbox numbers the frames of an agent in the order they were written and resends the
// unacked ones in that order after a reconnect, and control keeps one frame per number, so the records of a stream
// arrive once and in the order the agent wrote them.
//
// A record that could not be queued (a full disk) is lost, and the stream has a hole from there. The sender says so:
// a gap record goes out before the next record of that stream. It never reorders, repairs or resends a record itself.
import { type AppHealth, type AssignmentResult, errorMessage, type JobOutcome, type StreamId, type StreamRecord } from '@roverqa/shared';
import type { DurableType, PayloadOf } from './outbox.js';

/** What the sender needs of the link to control: queue a durable frame (ControlClient.sendDurable). */
export interface RecordLink {
  /** The frame's seq; null when the connected control does not take this frame type. Throws when it cannot be queued. */
  sendDurable<T extends DurableType>(type: T, payload: PayloadOf<T>): number | null;
}

/** The stream a record belongs to. */
function streamOf(r: StreamRecord): StreamId {
  switch (r.type) {
    case 'input':
      return r.input.stream;
    case 'act':
      return r.act.stream;
    case 'report':
      return r.report.stream;
    case 'attempt_end':
      return r.attempt_end.stream;
    case 'gap':
      return r.gap.stream;
    case 'rejected':
      return r.rejected.stream;
  }
}

/** Sends the records of one job. */
export class RecordSender {
  /** Per stream: the seq of the last input queued, and whether a record was lost since. */
  private readonly streams = new Map<StreamId, { lastSeq: number; lost: boolean }>();

  constructor(
    private readonly link: RecordLink,
    private readonly jobId: string,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Queue a frame. False when control does not take it or it could not be queued (logged; never thrown). */
  private queue<T extends DurableType>(type: T, payload: PayloadOf<T>): 'queued' | 'not_taken' | 'lost' {
    try {
      return this.link.sendDurable(type, payload) === null ? 'not_taken' : 'queued';
    } catch (e) {
      this.log(`a ${type} frame could not be queued: ${errorMessage(e)}`);
      return 'lost';
    }
  }

  /**
   * One record of a stream, in the order the agent wrote it. True when it was queued. After a record of the stream was
   * lost, a gap record goes first.
   */
  record(record: StreamRecord): boolean {
    const stream = streamOf(record);
    const s = this.streams.get(stream) ?? { lastSeq: -1, lost: false };
    this.streams.set(stream, s);
    if (s.lost && record.type !== 'gap') {
      const gap = {
        stream,
        after_seq: s.lastSeq,
        reason: 'gap_in_stream' as const,
        detail: 'a record of this stream could not be queued and is lost',
      };
      if (this.queue('stream.record', { job_id: this.jobId, record: { type: 'gap', gap } }) !== 'queued') return false;
      s.lost = false;
    }
    const sent = this.queue('stream.record', { job_id: this.jobId, record });
    if (sent === 'lost') s.lost = true;
    if (sent !== 'queued') return false;
    if (record.type === 'input') s.lastSeq = record.input.seq;
    if (record.type === 'gap') s.lost = false;
    return true;
  }

  /** What came of an assignment. */
  assignmentResult(result: AssignmentResult): boolean {
    return this.queue('assignment.result', { job_id: this.jobId, result }) === 'queued';
  }

  /** A health check of the app instance the job uses. */
  appHealth(health: AppHealth): boolean {
    return this.queue('app.health', { job_id: this.jobId, health }) === 'queued';
  }

  /** How the job ended. */
  jobOutcome(outcome: JobOutcome): boolean {
    return this.queue('job.outcome', { job_id: this.jobId, outcome }) === 'queued';
  }
}
