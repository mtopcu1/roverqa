// The verification of a finding, as the API shows it (getFindingVerification): the checks of the leads the finding
// was made of, each with the strategies of its plans and the verdict as its checker sent it. Control stores them as
// sent and computes nothing from them; the finding detail of the dashboard reads them here.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { Verdict } from '../engine/results.js';
import { LeadId } from '../ids.js';
import { Unknown } from './known.js';

/**
 * Where a check is:
 * - `requested`: asked of the checker, no plan is being replayed yet (`waiting` says why when the checker could not answer);
 * - `running`: a plan is being replayed;
 * - `judged`: the checker sent its verdict;
 * - `stopped`: it ended without a verdict (the lead was held, dismissed or closed meanwhile).
 */
export const FINDING_CHECK_STATES = ['requested', 'running', 'judged', 'stopped'] as const;

/** One check of one lead of the finding. */
export const FindingCheck = named(
  'FindingCheck',
  z.object({
    lead_id: LeadId,
    state: z.enum(FINDING_CHECK_STATES),
    /** Why the check waits for its checker; null when it does not wait. */
    waiting: Unknown.nullable(),
    /** The strategy of each plan the checker sent for this check, in the order they came. */
    strategies: z.array(z.string().min(1).max(64)),
    /** The verdict as sent, with the judgement of every attempt; null until the check is judged. */
    verdict: Verdict.nullable(),
    requested_at: Timestamp,
    updated_at: Timestamp,
  }),
);
export type FindingCheck = z.infer<typeof FindingCheck>;

export const FindingVerification = named(
  'FindingVerification',
  z.object({
    finding_id: id('finding'),
    /** Oldest first; empty when no lead of the finding was checked (a finding an agent reported, for one). */
    checks: z.array(FindingCheck),
    /**
     * True when the checks are those of a verification stored before leads were kept as sent: they are shown in the
     * shape of today and nothing is asked of a checker for them again.
     */
    read_only: z.boolean(),
  }),
  'The checks of the leads a finding was made of, each with the verdict as sent.',
);
export type FindingVerification = z.infer<typeof FindingVerification>;

/** The read route's fixed parts (api.ts adds its path and params): kept with the schema so the route table stays small. */
export const FINDING_VERIFICATION_ROUTE = {
  method: 'get',
  operationId: 'getFindingVerification',
  summary:
    'The checks of the leads the finding was made of: the strategies planned and the verdict as sent, attempt by attempt; ' +
    'no checks when no lead of the finding was checked',
  tag: 'findings',
  response: FindingVerification,
} as const;
