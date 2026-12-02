// Assignments and what came of them (assignments, target_answers). A job has one open assignment at most; its result
// is stored as the agent sent it. What a checker answered when asked for targets is kept per job, so that "it cannot
// say" stays apart from "nothing is left".
import type { Assignment, AssignmentResult, Targets, Unknown } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { conflict } from '../util/errors.js';
import { all, fromJson, json, one, type RowOf } from './rows.js';

export interface StoredAssignment {
  assignment: Assignment;
  project_id: string;
  run_id: string | null;
  opened_at: string;
  /** Missing while the assignment is open. */
  result?: AssignmentResult['result'];
  result_at?: string;
}

/** What the checker last said about the targets of a job. */
export type TargetAnswer = { asked_at: string } & (
  | { answer: 'targets'; count: number }
  | { answer: 'none_left' }
  | { answer: 'unknown'; unknown: Unknown }
);

/** Results of the assignments of a run or a job, counted. The follow rate is executed over executed plus skipped. */
export interface AssignmentCounts {
  open: number;
  executed: number;
  skipped: number;
  /** Skips per reason code. */
  skipped_by: Record<string, number>;
  /** Null when no assignment has a result yet: there is nothing to take a rate of. */
  follow_rate: number | null;
}

type Row = RowOf<'assignments'>;
type AnswerRow = RowOf<'target_answers'>;

const fromRow = (r: Row): StoredAssignment => ({
  assignment: fromJson<Assignment>(json({ id: r.id, job_id: r.job_id, target: fromJson<unknown>(r.target_json) })),
  project_id: r.project_id,
  run_id: r.run_id,
  opened_at: r.opened_at,
  ...(r.result_json && r.result_at ? { result: fromJson<AssignmentResult>(r.result_json).result, result_at: r.result_at } : {}),
});

const answerFromRow = (r: AnswerRow): TargetAnswer => {
  if (r.answer === 'unknown' && r.unknown_json)
    return { asked_at: r.asked_at, answer: 'unknown', unknown: fromJson<Unknown>(r.unknown_json) };
  if (r.answer === 'targets') return { asked_at: r.asked_at, answer: 'targets', count: r.count };
  return { asked_at: r.asked_at, answer: 'none_left' };
};

export class AssignmentStore {
  constructor(private readonly db: Db) {}

  /** Opens an assignment. A job that still has an open one is refused: it gets that one again, not a second. */
  open(assignment: Assignment, of: { project_id: string; run_id: string | null }, at: string): StoredAssignment {
    const open = this.openOf(assignment.job_id);
    if (open) throw conflict(`job ${assignment.job_id} has the open assignment ${open.assignment.id}`);
    this.db
      .prepare(
        `INSERT INTO assignments (id, project_id, run_id, job_id, target_id, screen_id, target_json, opened_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        assignment.id,
        of.project_id,
        of.run_id,
        assignment.job_id,
        assignment.target.id,
        assignment.target.screen_id,
        json(assignment.target),
        at,
      );
    return { assignment, project_id: of.project_id, run_id: of.run_id, opened_at: at };
  }

  get(id: string): StoredAssignment | null {
    const r = one<Row>(this.db, 'SELECT * FROM assignments WHERE id = ?', id);
    return r ? fromRow(r) : null;
  }

  /** The open assignment of a job; null when it has none. */
  openOf(jobId: string): StoredAssignment | null {
    const r = one<Row>(this.db, 'SELECT * FROM assignments WHERE job_id = ? AND result IS NULL', jobId);
    return r ? fromRow(r) : null;
  }

  /** The assignments of a job, oldest first. */
  ofJob(jobId: string): StoredAssignment[] {
    return all<Row>(this.db, 'SELECT * FROM assignments WHERE job_id = ? ORDER BY opened_at, id', jobId).map(fromRow);
  }

  /**
   * Stores the result of an assignment as sent. The first result stays: `stored` is false for an assignment that has
   * one (the agent sent it again) and for one control never opened (`assignment` is then null).
   */
  setResult(result: AssignmentResult, at: string): { stored: boolean; assignment: StoredAssignment | null } {
    const res = this.db
      .prepare('UPDATE assignments SET result = ?, reason_code = ?, result_json = ?, result_at = ? WHERE id = ? AND result IS NULL')
      .run(result.result.type, result.result.type === 'skipped' ? result.result.reason_code : null, json(result), at, result.assignment_id);
    return { stored: res.changes > 0, assignment: this.get(result.assignment_id) };
  }

  /** The results of a run's assignments (or a job's), counted from the stored results and from nothing else. */
  counts(of: { run_id: string } | { job_id: string }): AssignmentCounts {
    const [column, id] = 'run_id' in of ? ['run_id', of.run_id] : ['job_id', of.job_id];
    const rows = all<{ result: string | null; reason_code: string | null; n: number }>(
      this.db,
      `SELECT result, reason_code, COUNT(*) AS n FROM assignments WHERE ${column} = ? GROUP BY result, reason_code`,
      id,
    );
    const counts: AssignmentCounts = { open: 0, executed: 0, skipped: 0, skipped_by: {}, follow_rate: null };
    for (const r of rows) {
      if (r.result === null) counts.open += r.n;
      else if (r.result === 'executed') counts.executed += r.n;
      else {
        counts.skipped += r.n;
        const code = r.reason_code ?? 'other';
        counts.skipped_by[code] = (counts.skipped_by[code] ?? 0) + r.n;
      }
    }
    const done = counts.executed + counts.skipped;
    if (done > 0) counts.follow_rate = counts.executed / done;
    return counts;
  }

  /** Keeps what the checker answered when asked for the targets of a job: how many, none left, or that it cannot say. */
  putTargetAnswer(job: { id: string; project_id: string; run_id: string | null }, answer: Targets, at: string): void {
    const kind = !answer.known ? 'unknown' : answer.value.length > 0 ? 'targets' : 'none_left';
    this.db
      .prepare(
        `INSERT INTO target_answers (job_id, project_id, run_id, answer, count, unknown_json, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET answer = excluded.answer, count = excluded.count, unknown_json = excluded.unknown_json,
           asked_at = excluded.asked_at`,
      )
      .run(job.id, job.project_id, job.run_id, kind, answer.known ? answer.value.length : 0, answer.known ? null : json(answer), at);
  }

  targetAnswer(jobId: string): TargetAnswer | null {
    const r = one<AnswerRow>(this.db, 'SELECT * FROM target_answers WHERE job_id = ?', jobId);
    return r ? answerFromRow(r) : null;
  }

  /** The last answer per job of a run, by job id. */
  targetAnswersOfRun(runId: string): Map<string, TargetAnswer> {
    return new Map(
      all<AnswerRow>(this.db, 'SELECT * FROM target_answers WHERE run_id = ?', runId).map((r) => [r.job_id, answerFromRow(r)]),
    );
  }
}
