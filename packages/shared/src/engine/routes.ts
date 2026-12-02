// The engine's HTTP routes (docs/reference/engine-contract.md#routes): served by the engine, called by control only.
// The engine never calls control back; it reads frames from control's blob store by sha256 like any API client.
// `pnpm gen:openapi` writes them to engine-openapi.json, separate from control's own openapi.json.
import { z } from 'zod';
import { id, named, Pagination, Timestamp } from '../common.js';
import { SuspectReport } from '../protocol.js';
import type { EngineRouteDef } from '../route-def.js';
import { ActionFact } from './action-fact.js';
import { Lead } from './lead.js';
import { EngineId } from './open.js';
import { ENGINE_API_PREFIX, EngineHealth, EngineHello, EngineHelloResponse } from './service.js';
import { VerifyPlan } from './verify-plan.js';
import { VerifyAttempt, VerifyReport } from './verify-report.js';

/** Up to this many facts per POST /facts call. */
export const ENGINE_MAX_FACTS_PER_BATCH = 500;

export const IngestFactsRequest = named(
  'IngestFactsRequest',
  z.object({ facts: z.array(ActionFact).min(1).max(ENGINE_MAX_FACTS_PER_BATCH) }),
);
export type IngestFactsRequest = z.infer<typeof IngestFactsRequest>;

/** How many facts were new; re-sent ones (same id) are skipped, so a retried batch is safe. */
export const IngestFactsResponse = named(
  'IngestFactsResponse',
  z.object({ accepted: z.number().int().nonnegative(), duplicates: z.number().int().nonnegative() }),
);
export type IngestFactsResponse = z.infer<typeof IngestFactsResponse>;

export const LeadPage = named('LeadPage', z.object({ items: z.array(Lead), page: Pagination }));
export type LeadPage = z.infer<typeof LeadPage>;

/** Control asks for a plan to verify a suspect: an engine lead, or a suspect an agent raised. */
export const CreatePlanRequest = named(
  'CreatePlanRequest',
  z.object({
    suspect: SuspectReport,
    /** The app to replay on (control knows the instances and the reset). */
    target: VerifyPlan.shape.target,
    /**
     * Missing `deadline_at`: the engine sets it (an engine with the `plan_deadline` capability); the plan it answers
     * always carries one.
     */
    limits: VerifyPlan.shape.limits.extend({ deadline_at: VerifyPlan.shape.limits.shape.deadline_at.optional() }),
  }),
);
export type CreatePlanRequest = z.infer<typeof CreatePlanRequest>;

/** Control tells the engine a replay job ended, so it can judge the round. */
export const RoundEndedRequest = named(
  'RoundEndedRequest',
  z.object({
    strategy: z.number().int().nonnegative(),
    job_id: id('job'),
    /** `lost`: the job vanished (agent gone, deadline). Never read as "not reproduced". */
    job_end: z.enum(['completed', 'failed', 'cancelled', 'lost']),
    ended_at: Timestamp,
    /**
     * Control reads `judging` answers (it sends true only to an engine with the `round_status` capability): the engine
     * may answer `judging` at once and judge in the background, and control polls GET /plans/{plan_id}/rounds/{strategy}.
     * Missing or false: the engine answers when the round is judged.
     */
    accept_judging: z.boolean().optional(),
  }),
);
export type RoundEndedRequest = z.infer<typeof RoundEndedRequest>;

/** What control does next for a plan: queue a replay job for another strategy, or take the report. */
export const PlanNextStep = named(
  'PlanNextStep',
  z.discriminatedUnion('next', [
    z.object({ next: z.literal('run_strategy'), strategy: z.number().int().nonnegative() }),
    z.object({ next: z.literal('done'), report: VerifyReport }),
  ]),
);
export type PlanNextStep = z.infer<typeof PlanNextStep>;

/** Longest wait an engine may ask for between two polls of a round it is judging. */
export const ENGINE_MAX_POLL_AFTER_MS = 60_000;

/**
 * Where the judging of an ended round is (the `round_status` capability): a PlanNextStep once judged, or `judging`
 * while the engine is still at it; control asks again after `poll_after_ms`. The answer to POST /plans/{plan_id}/rounds
 * with `accept_judging`, and to GET /plans/{plan_id}/rounds/{strategy}.
 */
export const RoundStatus = named(
  'RoundStatus',
  z.discriminatedUnion('next', [
    ...PlanNextStep.options,
    z.object({ next: z.literal('judging'), poll_after_ms: z.number().int().positive().max(ENGINE_MAX_POLL_AFTER_MS) }),
  ]),
);
export type RoundStatus = z.infer<typeof RoundStatus>;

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

const Ok = named('EngineOk', z.object({ ok: z.literal(true) }));
const e = (p: string) => `${ENGINE_API_PREFIX}${p}`;
const planParams = z.object({ plan_id: EngineId });
const roundParams = planParams.extend({ strategy: z.coerce.number().int().nonnegative() });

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
    method: 'post',
    path: e('/facts'),
    operationId: 'engineIngestFacts',
    summary: 'Send a batch of action facts',
    tag: 'engine',
    body: IngestFactsRequest,
    response: IngestFactsResponse,
  },
  {
    method: 'get',
    path: e('/leads'),
    operationId: 'engineListLeads',
    summary: 'Leads raised since a cursor',
    tag: 'engine',
    query: z.object({
      project_id: id('project'),
      cursor: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    }),
    response: LeadPage,
  },
  {
    method: 'get',
    path: e('/usage'),
    operationId: 'engineUsage',
    summary: 'What the engine spent on a project in a time window',
    tag: 'engine',
    query: z.object({ project_id: id('project'), from: Timestamp, to: Timestamp }),
    response: EngineUsage,
  },
  {
    method: 'post',
    path: e('/plans'),
    operationId: 'engineCreatePlan',
    summary: 'Plan the verification of a suspect',
    tag: 'engine',
    body: CreatePlanRequest,
    response: VerifyPlan,
    status: 201,
  },
  {
    method: 'post',
    path: e('/plans/{plan_id}/attempts'),
    operationId: 'engineRecordAttempt',
    summary: 'Record one replay attempt',
    tag: 'engine',
    params: planParams,
    body: VerifyAttempt,
    response: Ok,
  },
  {
    method: 'post',
    path: e('/plans/{plan_id}/rounds'),
    operationId: 'engineRoundEnded',
    summary: 'A replay job ended: judge its round',
    tag: 'engine',
    params: planParams,
    body: RoundEndedRequest,
    /** A PlanNextStep; `judging` only to a request with `accept_judging`. */
    response: RoundStatus,
  },
  {
    method: 'get',
    path: e('/plans/{plan_id}/rounds/{strategy}'),
    operationId: 'engineRoundStatus',
    summary: 'Where the judging of an ended round is (the round_status capability)',
    tag: 'engine',
    params: roundParams,
    response: RoundStatus,
  },
  {
    method: 'get',
    path: e('/plans/{plan_id}/report'),
    operationId: 'engineGetReport',
    summary: 'The report of a finished plan',
    tag: 'engine',
    params: planParams,
    response: VerifyReport,
  },
] as const satisfies readonly EngineRouteDef[];
