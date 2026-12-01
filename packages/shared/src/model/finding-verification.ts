// A finding's verification by the engine, as the API shows it (getFindingVerification): where it is, the strategies
// the engine planned in the order it tries them, and its report once it decided. Control keeps the plan and the
// report it got from the engine; the dashboard's finding detail reads them here.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { EngineId } from '../engine/open.js';
import { VerifyStrategy } from '../engine/verify-plan.js';
import { VerifyReport } from '../engine/verify-report.js';

/**
 * Where the verification is:
 * - `none`: not verified through the engine (no engine, or verified before one was enabled);
 * - `planning`: control asked the engine for a plan;
 * - `running`: replay jobs run the plan's strategies;
 * - `done`: the engine decided, `report` holds its verdict;
 * - `failed`: the engine could not be asked or answered out of contract (`error`); the finding is inconclusive;
 * - `stopped`: a user action stopped it before the engine decided (`error` says why).
 */
export const FINDING_VERIFICATION_STATES = ['none', 'planning', 'running', 'done', 'failed', 'stopped'] as const;
export const FindingVerificationState = named('FindingVerificationState', z.enum(FINDING_VERIFICATION_STATES));
export type FindingVerificationState = z.infer<typeof FindingVerificationState>;

export const FindingVerification = named(
  'FindingVerification',
  z.object({
    finding_id: id('finding'),
    state: FindingVerificationState,
    /** The engine's plan; null before it planned (or with state `none`). */
    plan_id: EngineId.nullable(),
    /** The plan's strategies in the order the engine tries them; [] without a plan. */
    strategies: z.array(VerifyStrategy),
    /** The engine's report; null until it decided. */
    report: VerifyReport.nullable(),
    /** Why the verification failed or was stopped; null otherwise. */
    error: z.string().nullable(),
    /** When the verification last changed; null with state `none`. */
    updated_at: Timestamp.nullable(),
  }),
  "A finding's verification by the engine: its state, the planned strategies and the report.",
);
export type FindingVerification = z.infer<typeof FindingVerification>;

/** The read route's fixed parts (api.ts adds its path and params): kept with the schema so the route table stays small. */
export const FINDING_VERIFICATION_ROUTE = {
  method: 'get',
  operationId: 'getFindingVerification',
  summary:
    "The finding's verification by the engine: its state, the planned strategies in order and the engine's report " +
    '(verdict, attempts, rounds tried, direct and full path); state `none` when the engine did not verify it',
  tag: 'findings',
  response: FindingVerification,
} as const;
