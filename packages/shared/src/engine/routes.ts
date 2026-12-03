// The engine's HTTP routes (docs/reference/engine-contract.md#routes): served by the engine, called by control only.
// The engine never calls control back; it reads frames from control's blob store by sha256 like any API client.
// `pnpm gen:openapi` writes them to engine-openapi.json, separate from control's own openapi.json.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { JobId, LeadId, PlanId, StreamId } from '../ids.js';
import { AppHealth } from '../model/app-health.js';
import { Known } from '../model/known.js';
import type { EngineRouteDef } from '../route-def.js';
import { checkStreams, StreamRecord, type StreamState } from './records.js';
import { LeadV2, Verdict, VerifyPlanV2 } from './results.js';
import { ENGINE_API_PREFIX, ENGINE_API_PREFIX_V2, EngineHealth, EngineHello, EngineHelloResponse } from './service.js';

export type { EngineRouteDef } from '../route-def.js';

/**
 * What the engine spent on a project between `from` and `to` (the `usage` capability): the CPU time its perception
 * took and the frames it read. Its vision calls go through control's configured API and are in control's own usage
 * records already, so they are not here.
 */
export const EngineUsage = named(
  'EngineUsage',
  z.object({
    project_id: id('project'),
    from: Timestamp,
    to: Timestamp,
    perception: z.object({ cpu_ms: z.number().int().nonnegative(), frames: z.number().int().nonnegative() }),
  }),
);
export type EngineUsage = z.infer<typeof EngineUsage>;

const e = (p: string) => `${ENGINE_API_PREFIX}${p}`;

export const ENGINE_ROUTES = [
  {
    method: 'post',
    path: e('/hello'),
    operationId: 'engineHello',
    summary: 'Agree on a contract version',
    tag: 'engine',
    body: EngineHello,
    response: EngineHelloResponse,
  },
  { method: 'get', path: e('/health'), operationId: 'engineHealth', summary: 'Engine health', tag: 'engine', response: EngineHealth },
  {
    method: 'get',
    path: e('/usage'),
    operationId: 'engineUsage',
    summary: 'What the engine spent on a project in a time window',
    tag: 'engine',
    query: z.object({ project_id: id('project'), from: Timestamp, to: Timestamp }),
    response: EngineUsage,
  },
] as const satisfies readonly EngineRouteDef[];

// ---------------------------------------------------------------------------------------------------------------------
// Records in, leads and verdicts out (contract version 2).

/** Up to this many records per POST /records call. */
export const ENGINE_MAX_RECORDS_PER_BATCH = 500;

/** One record on its way to the engine, with whose it is and how the app it was made on is. */
export const IngestRecord = named(
  'IngestRecord',
  z.object({
    project_id: id('project'),
    /** Missing for a job without a run. */
    run_id: id('run').optional(),
    job_id: JobId,
    /** The last health check of the app instance the record was made on. An engine reads an unhealthy app as that. */
    app_health: AppHealth,
    /**
     * The place of the record in its stream as control received it, counting records of every type from 0. A re-sent
     * record carries the same number, and that pair (stream, number) is what makes it the same record: a gap or a
     * rejected record has no id of its own.
     */
    record_no: z.number().int().nonnegative(),
    record: StreamRecord,
  }),
);
export type IngestRecord = z.infer<typeof IngestRecord>;

/** The stream a record belongs to. */
function streamOf(record: StreamRecord): StreamId {
  if (record.type === 'input') return record.input.stream;
  if (record.type === 'act') return record.act.stream;
  if (record.type === 'report') return record.report.stream;
  if (record.type === 'attempt_end') return record.attempt_end.stream;
  if (record.type === 'gap') return record.gap.stream;
  return record.rejected.stream;
}

/** Where each stream of a batch starts: a batch may start anywhere, what came before is the receiver's to know. */
function batchStarts(records: readonly StreamRecord[]): StreamState[] {
  const starts = new Map<StreamId, StreamState>();
  for (const record of records) {
    const stream = streamOf(record);
    if (starts.has(stream)) continue;
    if (record.type === 'input')
      starts.set(stream, { stream, last_seq: record.input.seq - 1, gap: false, ended: false, open: [], closed_acts: [] });
    if (record.type === 'gap')
      starts.set(stream, { stream, last_seq: record.gap.after_seq, gap: false, ended: false, open: [], closed_acts: [] });
  }
  return [...starts.values()];
}

/** The id of a record that has one, with its type in front so two kinds never meet. */
function idOf(record: StreamRecord): string | undefined {
  if (record.type === 'input') return `input ${record.input.id}`;
  if (record.type === 'act') return `act ${record.act.id}`;
  if (record.type === 'report') return `report ${record.report.id}`;
  return undefined;
}

/** What a batch must hold beyond the order of each stream: one owner per stream, no record twice, one end. */
function batchProblems(batch: readonly IngestRecord[]): string[] {
  const problems: string[] = [];
  const owners = new Map<StreamId, string>();
  const last = new Map<StreamId, number>();
  const ended = new Set<StreamId>();
  const ids = new Set<string>();
  for (const item of batch) {
    const stream = streamOf(item.record);
    const owner = `${item.project_id} ${item.run_id ?? ''} ${item.job_id}`;
    if ((owners.get(stream) ?? owner) !== owner) problems.push(`stream ${stream} belongs to two jobs, runs or projects`);
    owners.set(stream, owner);
    const before = last.get(stream);
    if (before !== undefined && item.record_no !== before + 1)
      problems.push(`stream ${stream}: record_no ${item.record_no} follows ${before}`);
    last.set(stream, item.record_no);
    const recordId = idOf(item.record);
    if (recordId !== undefined && ids.has(recordId)) problems.push(`stream ${stream}: ${recordId} is in the batch twice`);
    if (recordId !== undefined) ids.add(recordId);
    if (item.record.type !== 'attempt_end') continue;
    if (ended.has(stream)) problems.push(`stream ${stream} ends twice`);
    ended.add(stream);
  }
  return problems;
}

/**
 * An ordered batch of records. Checked here: the order inside the batch (no hole and no frame break without a gap
 * record), that a stream has one owner and one end, that `record_no` counts up by one per stream, and that no id is
 * in the batch twice. Against what it already has, the engine checks the rest and refuses with `conflict`: a stream
 * whose first `record_no` in the batch is neither one it has nor its last plus one, and a `record_no` it has with
 * another record under it.
 */
export const IngestRecordsRequest = named(
  'IngestRecordsRequest',
  z.object({ records: z.array(IngestRecord).min(1).max(ENGINE_MAX_RECORDS_PER_BATCH) }).superRefine((batch, ctx) => {
    const records = batch.records.map((r) => r.record);
    for (const p of checkStreams(records, batchStarts(records)).problems)
      ctx.addIssue({ code: 'custom', path: ['records'], message: `${p.rule} in stream ${p.stream} at seq ${p.seq}: ${p.problem}` });
    for (const message of batchProblems(batch.records)) ctx.addIssue({ code: 'custom', path: ['records'], message });
  }),
);
export type IngestRecordsRequest = z.infer<typeof IngestRecordsRequest>;

/**
 * How many records were new, and how many the engine already had. A record is the same record when its stream and
 * its `record_no` are the same and it holds the same content: a re-sent one is skipped, so a retried batch is safe.
 * No record is ever skipped for another reason: a known `record_no` with other content, and an id that repeats under
 * a new `record_no`, are refused with `conflict`. For a
 * stream whose first record was in the batch: whether the screen it starts on is one the engine knows.
 */
export const IngestRecordsResponse = named(
  'IngestRecordsResponse',
  z.object({
    accepted: z.number().int().nonnegative(),
    duplicates: z.number().int().nonnegative(),
    start_screens: z.array(z.object({ stream: StreamId, start_screen: Known(z.enum(['recognised', 'unrecognised'])) })),
  }),
);
export type IngestRecordsResponse = z.infer<typeof IngestRecordsResponse>;

/** A page of leads, oldest first. `next_cursor` is missing on the last page. */
export const LeadPageV2 = named('LeadPageV2', z.object({ items: z.array(LeadV2), next_cursor: z.string().min(1).optional() }));
export type LeadPageV2 = z.infer<typeof LeadPageV2>;

/** Control asks for a plan to check one lead. The attempts of the plan come back as records, through ingest. */
export const VerifyLeadRequest = named('VerifyLeadRequest', z.object({ project_id: id('project') }));
export type VerifyLeadRequest = z.infer<typeof VerifyLeadRequest>;

/** The verdict of a plan: known once the engine has judged its attempts, unknown (with the reason) until then. */
export const VerdictAnswer = named('VerdictAnswer', Known(Verdict));
export type VerdictAnswer = z.infer<typeof VerdictAnswer>;

const e2 = (p: string) => `${ENGINE_API_PREFIX_V2}${p}`;

export const ENGINE_ROUTES_V2 = [
  {
    method: 'post',
    path: e2('/records'),
    operationId: 'engineIngestRecords',
    summary: 'Send an ordered batch of records',
    tag: 'engine',
    body: IngestRecordsRequest,
    response: IngestRecordsResponse,
  },
  {
    method: 'get',
    path: e2('/leads'),
    operationId: 'engineListLeadsV2',
    summary: 'Leads raised since a cursor, with their defect keys and gates',
    tag: 'engine',
    query: z.object({
      project_id: id('project'),
      cursor: z.string().min(1).optional(),
      /** Missing: the engine's own page size, at most 500. Digits only: a query value is text, and nothing else is read as a number. */
      limit: z
        .string()
        .regex(/^(?:[1-9]\d?|[1-4]\d\d|500)$/)
        .optional(),
    }),
    response: LeadPageV2,
  },
  {
    method: 'post',
    path: e2('/leads/{lead_id}/verify'),
    operationId: 'engineVerifyLead',
    summary: 'Plan the check of a lead',
    tag: 'engine',
    params: z.object({ lead_id: LeadId }),
    body: VerifyLeadRequest,
    response: VerifyPlanV2,
    status: 201,
  },
  {
    method: 'get',
    path: e2('/plans/{plan_id}/verdict'),
    operationId: 'engineGetVerdict',
    summary: 'The verdict of a plan, unknown until its attempts are judged',
    tag: 'engine',
    params: z.object({ plan_id: PlanId }),
    response: VerdictAnswer,
  },
] as const satisfies readonly EngineRouteDef[];
