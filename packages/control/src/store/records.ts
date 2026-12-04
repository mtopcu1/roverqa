// The agents' records as sent (record_streams, stream_records). A record gets the next number of its stream when it
// arrives, and that number is its place for good: the order records are read back and forwarded in is the order they
// came in. Nothing here reads what a record means; the order check (shared `checkStreams`) is run on arrival and what
// it finds is kept beside the record, which is stored whatever it finds.
import { checkStreams, type Known, RunChecker, type StreamProblem, type StreamRecord, type StreamState } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { conflict } from '../util/errors.js';
import { all, count, fromJson, json, one, type RowOf } from './rows.js';

/** Whose a stream is, and who checks it. A stream has one owner from its first record on. */
export interface StreamOwner {
  project_id: string;
  run_id: string | null;
  job_id: string;
  checker: RunChecker;
}

export interface StoredStream extends StreamOwner {
  stream: string;
  /** How many records the stream has. */
  records: number;
  /** The last record the engine has taken; -1 when none. */
  forwarded_no: number;
  /** How the last try to forward went, while the engine has not taken every record. */
  forward: { failures: number; error: string | null; tried_at: string | null };
  /** What the engine said about the screen the stream starts on; missing until it answered. */
  start_screen?: Known<'recognised' | 'unrecognised'>;
  created_at: string;
}

export interface StoredRecord {
  stream: string;
  record_no: number;
  record: StreamRecord;
  /** What the order check found at this record. Empty for a record in order. */
  problems: StreamProblem[];
  received_at: string;
}

/** A stored record with the owner of its stream: what forwarding needs. */
export type OwnedRecord = StoredRecord & Pick<StreamOwner, 'project_id' | 'run_id' | 'job_id'>;

export type RecordType = StreamRecord['type'];

/** The stream a record belongs to. */
export function streamOf(record: StreamRecord): string {
  if (record.type === 'input') return record.input.stream;
  if (record.type === 'act') return record.act.stream;
  if (record.type === 'report') return record.report.stream;
  if (record.type === 'attempt_end') return record.attempt_end.stream;
  if (record.type === 'gap') return record.gap.stream;
  return record.rejected.stream;
}

/** The id a record is known by: its own for an input, an act or a report, the attempt's for an attempt end. */
function idOf(record: StreamRecord): string | null {
  if (record.type === 'input') return record.input.id;
  if (record.type === 'act') return record.act.id;
  if (record.type === 'report') return record.report.id;
  if (record.type === 'attempt_end') return record.attempt_end.attempt_id;
  return null;
}

type StreamRow = RowOf<'record_streams'>;
type RecordRow = RowOf<'stream_records'>;

const streamFromRow = (r: StreamRow): StoredStream => ({
  stream: r.stream,
  project_id: r.project_id,
  run_id: r.run_id,
  job_id: r.job_id,
  checker: RunChecker.parse(r.checker),
  records: r.next_record_no,
  forwarded_no: r.forwarded_no,
  forward: { failures: r.forward_failures, error: r.forward_error, tried_at: r.forward_tried_at },
  ...(r.start_screen_json ? { start_screen: fromJson<Known<'recognised' | 'unrecognised'>>(r.start_screen_json) } : {}),
  created_at: r.created_at,
});

const recordFromRow = (r: RecordRow): StoredRecord => ({
  stream: r.stream,
  record_no: r.record_no,
  record: fromJson<StreamRecord>(r.record_json),
  problems: r.problems_json ? fromJson<StreamProblem[]>(r.problems_json) : [],
  received_at: r.received_at,
});

const WAITING = "s.checker = 'engine' AND s.forwarded_no < s.next_record_no - 1";

export class RecordStore {
  constructor(private readonly db: Db) {}

  /**
   * Stores one record as the next of its stream. A record whose id is already stored (the agent sent it again) is not
   * stored twice: `stored` is false and the number is the one it has. A record that breaks the order of its stream is
   * stored like any other, with what the check found. A stream that already belongs to another job is refused.
   */
  append(owner: StreamOwner, record: StreamRecord, at: string): { stored: boolean; record_no: number; problems: StreamProblem[] } {
    return this.db.transaction(() => {
      const stream = streamOf(record);
      const id = idOf(record);
      const row = one<StreamRow>(this.db, 'SELECT * FROM record_streams WHERE stream = ?', stream);
      if (row && (row.project_id !== owner.project_id || row.job_id !== owner.job_id))
        throw conflict(`stream ${stream} belongs to job ${row.job_id}, not to job ${owner.job_id}`);
      if (id !== null) {
        const had = one<RecordRow>(this.db, 'SELECT * FROM stream_records WHERE type = ? AND record_id = ?', record.type, id);
        if (had && had.stream !== stream) throw conflict(`${record.type} ${id} is already in stream ${had.stream}`);
        if (had) return { stored: false, record_no: had.record_no, problems: recordFromRow(had).problems };
      }
      if (!row)
        this.db
          .prepare('INSERT INTO record_streams (stream, project_id, run_id, job_id, checker, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(stream, owner.project_id, owner.run_id, owner.job_id, owner.checker, at);
      const from = row?.state_json ? [fromJson<StreamState>(row.state_json)] : [];
      const checked = checkStreams([record], from);
      // A report and a rejected record do not move the order of their stream: the state stays as it was.
      const state = checked.states.find((s) => s.stream === stream) ?? from[0];
      const recordNo = row?.next_record_no ?? 0;
      const input = record.type === 'input' ? record.input : null;
      this.db
        .prepare(
          `INSERT INTO stream_records (stream, record_no, type, record_id, seq, acted_at, record_json, problems_json, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stream,
          recordNo,
          record.type,
          id,
          input?.seq ?? null,
          input?.acted_at ?? null,
          json(record),
          checked.problems.length ? json(checked.problems) : null,
          at,
        );
      this.db
        .prepare(
          `UPDATE record_streams SET next_record_no = ?, state_json = ?, first_acted_at = COALESCE(first_acted_at, ?)
           WHERE stream = ?`,
        )
        .run(recordNo + 1, state ? json(state) : null, input?.acted_at ?? null, stream);
      return { stored: true, record_no: recordNo, problems: checked.problems };
    })();
  }

  stream(stream: string): StoredStream | null {
    const r = one<StreamRow>(this.db, 'SELECT * FROM record_streams WHERE stream = ?', stream);
    return r ? streamFromRow(r) : null;
  }

  /** The streams of a job, oldest first. */
  streamsOfJob(jobId: string): StoredStream[] {
    return all<StreamRow>(this.db, 'SELECT * FROM record_streams WHERE job_id = ? ORDER BY created_at, stream', jobId).map(streamFromRow);
  }

  /** The records of a stream in order, from `from` on. */
  records(stream: string, opts: { from?: number; limit?: number } = {}): StoredRecord[] {
    return all<RecordRow>(
      this.db,
      'SELECT * FROM stream_records WHERE stream = ? AND record_no >= ? ORDER BY record_no LIMIT ?',
      stream,
      opts.from ?? 0,
      opts.limit ?? -1,
    ).map(recordFromRow);
  }

  /** The records of a job, stream by stream and in order, of the given types (all when none is given). */
  recordsOfJob(jobId: string, types: readonly RecordType[] = []): StoredRecord[] {
    return all<RecordRow>(
      this.db,
      `SELECT r.* FROM stream_records r JOIN record_streams s ON s.stream = r.stream
       WHERE s.job_id = ? AND (? = '[]' OR r.type IN (SELECT value FROM json_each(?)))
       ORDER BY s.created_at, s.stream, r.record_no`,
      jobId,
      json(types),
      json(types),
    ).map(recordFromRow);
  }

  /** The record with this id, with the owner of its stream; null when control never got it. */
  byId(type: Exclude<RecordType, 'gap' | 'rejected'>, id: string): OwnedRecord | null {
    const r = one<RecordRow & Pick<StreamRow, 'project_id' | 'run_id' | 'job_id'>>(
      this.db,
      `SELECT r.*, s.project_id, s.run_id, s.job_id FROM stream_records r JOIN record_streams s ON s.stream = r.stream
       WHERE r.type = ? AND r.record_id = ?`,
      type,
      id,
    );
    return r ? { ...recordFromRow(r), project_id: r.project_id, run_id: r.run_id, job_id: r.job_id } : null;
  }

  /**
   * The streams of engine runs that hold records the engine has not taken, in the order streams of a project are
   * read in: by the time of their first input, then by stream id. A stream without an input yet comes last.
   */
  waitingStreams(): StoredStream[] {
    return all<StreamRow>(
      this.db,
      `SELECT s.* FROM record_streams s WHERE ${WAITING} ORDER BY s.project_id, s.first_acted_at IS NULL, s.first_acted_at, s.stream`,
    ).map(streamFromRow);
  }

  /** How many records wait for the engine, in a project or in all. */
  waiting(projectId?: string): number {
    return count(
      this.db,
      `SELECT COALESCE(SUM(s.next_record_no - 1 - s.forwarded_no), 0) AS n FROM record_streams s
       WHERE ${WAITING} AND (? IS NULL OR s.project_id = ?)`,
      projectId ?? null,
      projectId ?? null,
    );
  }

  /** The records of a stream the engine has not taken, in order, at most `limit`. */
  pending(stream: string, limit: number): OwnedRecord[] {
    const s = this.stream(stream);
    if (!s) return [];
    return this.records(stream, { from: s.forwarded_no + 1, limit }).map((r) => ({
      ...r,
      project_id: s.project_id,
      run_id: s.run_id,
      job_id: s.job_id,
    }));
  }

  /** The engine has every record of the stream up to `through`. Never moves back. */
  markForwarded(stream: string, through: number): void {
    this.db
      .prepare(
        `UPDATE record_streams SET forwarded_no = MAX(forwarded_no, MIN(?, next_record_no - 1)), forward_failures = 0,
           forward_error = NULL, forward_tried_at = NULL
         WHERE stream = ?`,
      )
      .run(through, stream);
  }

  /**
   * The stream's last record is offered to the engine once more, when the engine had every record of the stream
   * (engine/facts.ts: a check of the stream's app instance came after them). False when records still wait, or the
   * stream has none.
   */
  forwardAgain(stream: string): boolean {
    const res = this.db
      .prepare(
        'UPDATE record_streams SET forwarded_no = forwarded_no - 1 WHERE stream = ? AND forwarded_no = next_record_no - 1 AND forwarded_no >= 0',
      )
      .run(stream);
    return res.changes > 0;
  }

  /** A try to forward the stream failed. Its records stay, to be sent again in the same order. */
  markForwardFailed(stream: string, error: string, at: string): void {
    this.db
      .prepare(
        'UPDATE record_streams SET forward_failures = forward_failures + 1, forward_error = ?, forward_tried_at = ? WHERE stream = ?',
      )
      .run(error.slice(0, 1000), at, stream);
  }

  /** What the engine answered about the screen the stream starts on, as sent. The first answer stays. */
  setStartScreen(stream: string, answer: Known<'recognised' | 'unrecognised'>): void {
    this.db
      .prepare('UPDATE record_streams SET start_screen_json = COALESCE(start_screen_json, ?) WHERE stream = ?')
      .run(json(answer), stream);
  }
}
