// The leads of a project (dashboard › Leads): every lead as its checker sent it, with where it is and what its last
// check said. A lead below the gate (a warning) is a lead like any other, with a held gate. A lead is no finding: its
// finding is made when a check of it has a verdict, and Findings shows it from then on. Also the sidebar's counts
// (open leads, open findings) and the Overview's cost card.
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { type LEAD_ORACLES, LeadV2, Verdict } from '../engine/results.js';
import type { RouteDef } from '../route-def.js';
import { Unknown } from './known.js';
import { RunChecker } from './runs.js';

const count = () => z.number().int().nonnegative();
const OracleCounts = z.object({ rule: count(), history: count(), claim: count() }) satisfies z.ZodType<
  Record<(typeof LEAD_ORACLES)[number], number>
>;

/** The sidebar's counts for a project. */
export const NavCounts = named(
  'NavCounts',
  z.object({
    /** Keys, as sent, that have an open lead: nobody checked or dismissed it yet. */
    leads_new: z.number().int().nonnegative(),
    /** Findings being verified or confirmed and not filed yet: the Findings page's open groups. */
    findings_open: z.number().int().nonnegative(),
  }),
);
export type NavCounts = z.infer<typeof NavCounts>;

/**
 * What finding bugs cost a project over a window, for the Overview's Engine cost card. Vision runs through the
 * configured API (paid per call), perception runs in the engine on CPU, and the brain runs on the user's Claude plan.
 */
export const EngineCost = named(
  'EngineCost',
  z.object({
    from: Timestamp,
    to: Timestamp,
    /** Findings confirmed in the window. */
    confirmed_bugs: z.number().int().nonnegative(),
    /** API spend from usage records (vision and embedder calls with a cost); the brain is on the Claude plan. */
    api: z.object({
      cost_usd: z.number().nonnegative(),
      calls: z.number().int().nonnegative(),
      per_confirmed_usd: z.number().nonnegative().nullable(),
    }),
    /** Brain tokens (on the Claude plan, not paid per call). */
    brain: z.object({ tokens: z.number().int().nonnegative(), per_confirmed_tokens: z.number().nonnegative().nullable() }),
    /** CPU time the engine spent on perception; null when the engine is off or doesn't report it (`reason`). */
    perception: z.object({ cpu_ms: z.number().int().nonnegative(), per_confirmed_ms: z.number().nonnegative().nullable() }).nullable(),
    perception_reason: z.string().nullable(),
    /** Leads received in the window, per oracle. */
    leads_by_oracle: OracleCounts,
  }),
);
export type EngineCost = z.infer<typeof EngineCost>;

/**
 * Where a lead as sent is: `open` (not checked, or its check could not say: then `could_not_check` has why),
 * `checking`, the verdict of its check (`reproduced`, `not_reproduced`, `flaky`), `dismissed`, or `closed`.
 */
export const SENT_LEAD_STATUSES = ['open', 'checking', 'reproduced', 'not_reproduced', 'flaky', 'dismissed', 'closed'] as const;

/** One lead as its checker sent it, with where it is and what its last check said. */
export const SentLead = named(
  'SentLead',
  z.object({
    lead_id: z.string(),
    /** Who raised and checks it: the engine, or the checks built into control. */
    checker: RunChecker,
    /** The run whose input triggered it; null when control does not hold that input. */
    run_id: id('run').nullable(),
    status: z.enum(SENT_LEAD_STATUSES),
    /** Why it has this status when there is something to say (e.g. why it was closed); null otherwise. */
    status_reason: z.string().nullable(),
    /** `held`: the checker sent it below its gate (a warning), with the reason as sent. */
    gate: z.object({ held: z.boolean(), reason: z.string().nullable() }),
    /** The verdict of its last judged check; null while it has none. `could_not_check` carries the reason. */
    verdict: Verdict.shape.verdict.nullable(),
    /** Why its check waits for the checker; null when it does not wait. */
    waiting: Unknown.nullable(),
    /** The finding made of it once a check had a verdict; null until then. */
    finding_id: id('finding').nullable(),
    /**
     * True for a lead stored before leads were kept as sent: it is shown in the shape of today, and is never checked
     * again or acted on.
     */
    read_only: z.boolean(),
    received_at: Timestamp,
    updated_at: Timestamp,
    /** The lead as sent; `sightings` are the inputs it was seen at again. */
    lead: LeadV2,
  }),
);
export type SentLead = z.infer<typeof SentLead>;

export const SentLeads = named(
  'SentLeads',
  z.object({
    /** Oldest first. Leads with the same `lead.key` are about the same defect. A held gate marks a warning. */
    leads: z.array(SentLead),
    /** Why the leads of a checker could not be read last time; empty when every checker answered. */
    waiting: z.array(z.object({ checker: RunChecker, unknown: Unknown })),
  }),
  "A project's leads as their checkers sent them: gate, sightings and the verdict of the last check.",
);
export type SentLeads = z.infer<typeof SentLeads>;

export const LeadActionRequest = named(
  'LeadActionRequest',
  z.object({
    /**
     * check: ask the checker of each lead to check it (a lead being checked keeps its check; a held, dismissed or
     * closed lead is refused). dismiss: set each lead aside; its open check stops. Leads are named by the id they
     * were sent with. One refused lead refuses the request, and nothing is changed.
     */
    action: z.enum(['check', 'dismiss']),
    lead_ids: z.array(z.string().min(1).max(128)).min(1).max(200),
  }),
);
export type LeadActionRequest = z.infer<typeof LeadActionRequest>;

/** The leads acted on, as they are now, in the order they were named. */
export const LeadActionResult = named('LeadActionResult', z.object({ items: z.array(SentLead) }));
export type LeadActionResult = z.infer<typeof LeadActionResult>;

// The routes live here, next to their shapes, and are spread into API_ROUTES (api.ts imports this file, so the
// prefix is spelled out rather than imported).
const v1 = (p: string) => `/api/v1${p}`;
const project = z.object({ project_id: id('project') });

export const LEAD_ROUTES = [
  {
    method: 'get',
    path: v1('/projects/{project_id}/leads'),
    operationId: 'listLeads',
    summary: 'The leads as their checkers sent them: held or passed, sightings, the verdict of the last check and the finding',
    tag: 'findings',
    params: project,
    response: SentLeads,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/leads/actions'),
    operationId: 'leadAction',
    summary: 'Ask for the check of leads, or dismiss them',
    tag: 'findings',
    params: project,
    body: LeadActionRequest,
    response: LeadActionResult,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/nav-counts'),
    operationId: 'getNavCounts',
    summary: "The sidebar's counts: open leads and open findings",
    tag: 'findings',
    params: project,
    response: NavCounts,
  },
] as const satisfies readonly RouteDef[];

/** The Overview's Engine cost card (spread into API_ROUTES with the usage routes). */
export const ENGINE_COST_ROUTES = [
  {
    method: 'get',
    path: v1('/projects/{project_id}/engine-cost'),
    operationId: 'getEngineCost',
    summary: 'API spend, brain tokens and perception CPU time per confirmed bug, and leads per oracle, over the last days',
    tag: 'usage',
    params: project,
    query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }),
    response: EngineCost,
  },
] as const satisfies readonly RouteDef[];
