// Finding rows → the Finding model. A finding's history (finding_events), confirm attempts (repro_attempts) and
// dedupe vector (vec_findings) live in other tables; they are loaded for a whole page at once, so reading N findings
// runs four statements, not 3N + 1.
import type { Finding } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, type RowOf } from './rows.js';

type FindingRow = RowOf<'findings'>;
type Attempt = Finding['repro_attempts'][number];

const j = <T>(s: string | null | undefined): T => (s == null ? (null as T) : (JSON.parse(s) as T));

function group<R, K>(rows: R[], key: (r: R) => K): Map<K, R[]> {
  const out = new Map<K, R[]>();
  for (const r of rows) {
    const list = out.get(key(r));
    if (list) list.push(r);
    else out.set(key(r), [r]);
  }
  return out;
}

const eventOf = (e: RowOf<'finding_events'>): Finding['history'][number] => ({
  at: e.at,
  from: e.from_status as Finding['history'][number]['from'],
  to: e.to_status as Finding['history'][number]['to'],
  actor: e.actor as Finding['history'][number]['actor'],
  note: e.note,
});

const attemptOf = (a: RowOf<'repro_attempts'>): Attempt => ({
  id: a.id,
  job_id: a.job_id,
  started_at: a.started_at,
  ended_at: a.ended_at,
  outcome: a.outcome as Attempt['outcome'],
  failed_at_step: a.failed_at_step,
  vision_check: j<Attempt['vision_check']>(a.vision_check_json),
  ...(a.attempt_index != null ? { index: a.attempt_index } : {}),
  ...(a.mode ? { mode: a.mode as NonNullable<Attempt['mode']> } : {}),
  ...(a.note != null ? { note: a.note } : {}),
  ...(a.response_json ? { response: j<Attempt['response']>(a.response_json) } : {}),
  ...(a.reason != null ? { reason: a.reason as NonNullable<Attempt['reason']> } : {}),
  ...(a.infra_error_json ? { infra_error: j<NonNullable<Attempt['infra_error']>>(a.infra_error_json) } : {}),
});

/**
 * Findings for rows read with `SELECT rowid, * FROM findings …`, in the same order. A row read without its rowid
 * has no dedupe vector (`dedupe_embedding: null`).
 */
export function findingsFromRows(db: Db, rows: FindingRow[]): Finding[] {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  const events = group(
    all<RowOf<'finding_events'>>(db, 'SELECT * FROM finding_events WHERE finding_id IN (SELECT value FROM json_each(?)) ORDER BY id', ids),
    (e) => e.finding_id,
  );
  const attempts = group(
    all<RowOf<'repro_attempts'>>(
      db,
      `SELECT * FROM repro_attempts WHERE finding_id IN (SELECT value FROM json_each(?)) AND purpose = 'confirm'
       ORDER BY started_at, id`,
      ids,
    ),
    (a) => a.finding_id,
  );
  const rowids = rows.map((r) => r.rowid).filter((n) => n != null);
  const vectors = new Set(
    rowids.length
      ? all<{ rowid: number }>(
          db,
          'SELECT rowid FROM vec_findings WHERE rowid IN (SELECT value FROM json_each(?))',
          JSON.stringify(rowids),
        ).map((v) => v.rowid)
      : [],
  );
  return rows.map((r) => fromRow(r, events.get(r.id) ?? [], attempts.get(r.id) ?? [], r.rowid != null && vectors.has(r.rowid)));
}

/** One finding; see findingsFromRows. */
export function findingFromRow(db: Db, r: FindingRow): Finding {
  return findingsFromRows(db, [r])[0]!;
}

function fromRow(r: FindingRow, events: RowOf<'finding_events'>[], attempts: RowOf<'repro_attempts'>[], hasVec: boolean): Finding {
  return {
    id: r.id,
    project_id: r.project_id,
    status: r.status as Finding['status'],
    title: r.title,
    severity: r.severity as Finding['severity'],
    expected: r.expected,
    actual: r.actual,
    reported_steps: r.reported_steps,
    symptom_check: r.symptom_check,
    screen_id: r.screen_id,
    reported_step_id: r.reported_step_id,
    reported_session_id: r.reported_session_id,
    reported_at: r.reported_at,
    dedupe_key: r.dedupe_key,
    dedupe_embedding: hasVec ? { table: 'vec_findings', rowid: r.rowid, model: 'unknown', dims: 384 } : null,
    duplicate_of: r.duplicate_of,
    occurrences: r.occurrences ?? 1,
    gate: r.gate_json ? j(r.gate_json) : null,
    ...(r.kind && r.kind !== 'bug' ? { kind: r.kind as Finding['kind'] } : {}),
    ...(r.timing_json ? { timing: j<Finding['timing']>(r.timing_json) } : {}),
    evidence: j(r.evidence_json),
    repro_path: j(r.repro_path_json),
    repro_attempts: attempts.map(attemptOf),
    ...(r.repro_analysis_json ? { repro_analysis: j<Finding['repro_analysis']>(r.repro_analysis_json) } : {}),
    issue: j(r.issue_json),
    history: events.map(eventOf),
    updated_at: r.updated_at,
    ...(r.symptom_kind ? { symptom_kind: r.symptom_kind as Finding['symptom_kind'] } : {}),
    ...(r.sightings_json ? { sightings: j<NonNullable<Finding['sightings']>>(r.sightings_json) } : {}),
    ...(r.path_source ? { path_source: r.path_source as Finding['path_source'] } : {}),
    ...(r.unmerged_from_json ? { unmerged_from: j<string[]>(r.unmerged_from_json) } : {}),
    ...(r.inconclusive_reason ? { inconclusive_reason: r.inconclusive_reason } : {}),
    ...(r.priority ? { priority: r.priority } : {}),
  };
}
