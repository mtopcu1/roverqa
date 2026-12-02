// Typed infrastructure errors (docs/reference/infra-errors.md): a model service Rover depends on (the vision endpoint,
// the brain) refused or didn't answer. Never the app's fault and never the path's: an attempt or step that hit one ends
// `infra_error` with the kind and what the provider said, a job that can't go on ends `blocked`, and a budget or auth
// refusal holds its run's queue until a preflight passes or someone resumes it.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';

/**
 * What kind of refusal it was.
 * - `budget`: out of credits or quota (HTTP 402, a key's spending limit, a usage limit until a reset time).
 * - `auth`: the key is missing, invalid or not allowed (401, 403).
 * - `rate_limit`: too many requests, still after the retries (429).
 * - `server`: the service failed, still after the retries (5xx, an answer without a result).
 * - `timeout`: no answer within the request timeout.
 * - `network`: no connection (refused, DNS, reset).
 */
export const INFRA_ERROR_KINDS = ['budget', 'auth', 'rate_limit', 'server', 'timeout', 'network'] as const;
export const InfraErrorKind = named('InfraErrorKind', z.enum(INFRA_ERROR_KINDS));
export type InfraErrorKind = z.infer<typeof InfraErrorKind>;

/** Kinds that won't go away by trying again: the run's queue is held until a preflight passes or a resume. */
export const QUEUE_HOLD_KINDS: readonly InfraErrorKind[] = ['budget', 'auth'];

/** Does an infra error of this kind hold its run's queue? */
export function holdsQueue(kind: InfraErrorKind): boolean {
  return QUEUE_HOLD_KINDS.includes(kind);
}

/**
 * The service that refused: the vision endpoint (Rover's own calls and the hands' locate and planning), the brain, or
 * the app under test when an agent can't reach it at job start (`network` or `timeout`; the endpoint is its URL).
 */
export const InfraService = named('InfraService', z.enum(['vision', 'brain', 'app']));
export type InfraService = z.infer<typeof InfraService>;

/** Longest provider message kept, after secrets are masked. */
export const INFRA_MESSAGE_MAX = 500;

export const InfraError = named(
  'InfraError',
  z.object({
    service: InfraService,
    kind: InfraErrorKind,
    /** The HTTP status the service answered; null without one (timeout, network, a CLI error). */
    http_status: z.number().int().min(100).max(599).nullable(),
    /** What the provider said, as it said it (masked, cut to INFRA_MESSAGE_MAX). */
    provider_message: z.string().max(INFRA_MESSAGE_MAX),
    /** vision: the endpoint id (`ve_…`); brain: the model; app: the URL the agent could not reach. null when unknown. */
    endpoint: z.string().nullable(),
    /** When the refusal lifts, when the provider said (a usage limit's reset). null: unknown. */
    retry_at: Timestamp.nullable().default(null),
    at: Timestamp,
  }),
  'A model service refused or did not answer: the kind, the HTTP status and what the provider said.',
);
export type InfraError = z.infer<typeof InfraError>;

/** One line for a job summary, a log line or a health row: "vision budget (402): Insufficient credits". */
export function infraErrorLine(e: Pick<InfraError, 'service' | 'kind' | 'http_status' | 'provider_message'>): string {
  const status = e.http_status !== null ? ` (${e.http_status})` : '';
  const said = e.provider_message.trim();
  return `${e.service} ${e.kind.replace('_', ' ')}${status}${said ? `: ${said}` : ''}`;
}

/**
 * A run's queue on hold (the circuit breaker): no new job of the run starts while it is set. Set on the run's first
 * budget or auth refusal; cleared by `POST /runs/{run_id}/resume` or once a preflight of the endpoint passes.
 */
export const RunQueueHold = named(
  'RunQueueHold',
  z.object({
    since: Timestamp,
    /** The job whose refusal set the hold. */
    job_id: id('job'),
    infra_error: InfraError,
    /** The last automatic preflight while held; null until one ran. */
    last_preflight_at: Timestamp.nullable().default(null),
    /** What it found, in words. */
    last_preflight: z.string().nullable().default(null),
  }),
  "Why a run's queue is held: the refusal that set it and the last preflight.",
);
export type RunQueueHold = z.infer<typeof RunQueueHold>;

/** A balance check of one vision endpoint before a run. */
export const BudgetCheck = named(
  'BudgetCheck',
  z.object({
    endpoint_id: id('visionEndpoint'),
    endpoint_name: z.string(),
    /**
     * `ok`: above the endpoint's minimum; `warn`: below it, the run may still start; `fail`: at or below zero, or the
     * key is refused: the run is refused; `unknown`: the provider offers no balance (a local server) or didn't answer.
     */
    status: z.enum(['ok', 'warn', 'fail', 'unknown']),
    /** Remaining balance in USD; null when unknown. */
    balance_usd: z.number().nullable(),
    /** The endpoint's `min_balance_usd`. */
    min_balance_usd: z.number().nonnegative(),
    /** One line: what was found. */
    detail: z.string(),
    checked_at: Timestamp,
  }),
);
export type BudgetCheck = z.infer<typeof BudgetCheck>;

/** The preflight of a run: a budget check per vision endpoint its jobs may use (the insight endpoint and fallbacks). */
export const RunPreflight = named(
  'RunPreflight',
  z.object({
    /** No check failed: a run may start. Warnings don't block. */
    ok: z.boolean(),
    checks: z.array(BudgetCheck),
  }),
  'Budget checks of the vision endpoints a run would use. A failing check refuses the run.',
);
export type RunPreflight = z.infer<typeof RunPreflight>;

/** The preflight's verdict from its checks: any `fail` refuses. */
export function preflightOk(checks: readonly Pick<BudgetCheck, 'status'>[]): boolean {
  return !checks.some((c) => c.status === 'fail');
}
