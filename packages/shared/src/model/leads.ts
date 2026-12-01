// The Leads inbox (dashboard › Leads): every lead the engine raised for a project, whatever its oracle layer, grouped
// by what it is about, with where each one is (new, at verification, confirmed, not confirmed, dismissed). Leads are
// never findings: a lead sent to verification becomes one, and Findings shows it from then on. Also the sidebar's
// counts (new leads, open findings).
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { Lead, OracleLayer } from '../engine/lead.js';
import { FindingStatus, Severity } from './findings.js';
import { WarningDismissal } from './warnings.js';

/**
 * Where a lead is, as the inbox shows it:
 * - `new`: not verified, not dismissed (an open warning, or a lead past the project's verification cap);
 * - `at_verification`: sent to verification (by the engine or a user), not decided yet;
 * - `confirmed`: verification confirmed it (its finding is confirmed, filed or finished);
 * - `not_confirmed`: verification ended without confirming it (not reproduced, rejected, a duplicate…);
 * - `dismissed`: a user (or the engine) dismissed it; it is never verified.
 */
export const LEAD_INBOX_STATUSES = ['new', 'at_verification', 'confirmed', 'not_confirmed', 'dismissed'] as const;
export const LeadInboxStatus = named('LeadInboxStatus', z.enum(LEAD_INBOX_STATUSES));
export type LeadInboxStatus = z.infer<typeof LeadInboxStatus>;

/** Inbox order: newest observation first, or most severe first (unjudged last, then newest). */
export const LEAD_SORTS = ['newest', 'severity'] as const;
export const LeadSort = named('LeadSort', z.enum(LEAD_SORTS));
export type LeadSort = z.infer<typeof LeadSort>;

/** One observation: a lead as the engine raised it, and where it is. */
export const LeadItem = named(
  'LeadItem',
  z.object({
    lead_id: z.string(),
    project_id: id('project'),
    status: LeadInboxStatus,
    /** The finding it became once sent to verification; null until then. */
    finding_id: id('finding').nullable(),
    finding_status: FindingStatus.nullable(),
    /** Why it waits (e.g. past the verification cap, or not placed in a session yet); null when nothing to say. */
    note: z.string().nullable(),
    pulled_at: Timestamp,
    /** Telling the engine about a user's dismissal; null when there is none to tell. */
    dismissal: WarningDismissal.nullable(),
    lead: Lead,
  }),
);
export type LeadItem = z.infer<typeof LeadItem>;

/**
 * Leads about the same thing (the same oracle basis, screen and element) with the same status: one row of the inbox.
 * `items` are its observations, newest first; the group's title, severity and layer are the newest one's.
 */
export const LeadGroup = named(
  'LeadGroup',
  z.object({
    /** Stable for the same basis, screen, element and status. */
    key: z.string(),
    layer: OracleLayer,
    status: LeadInboxStatus,
    title: z.string(),
    /** The most severe of its observations; null when none is judged. */
    severity: Severity.nullable(),
    observations: z.number().int().positive(),
    first_raised_at: Timestamp,
    last_raised_at: Timestamp,
    items: z.array(LeadItem).min(1),
  }),
);
export type LeadGroup = z.infer<typeof LeadGroup>;

const LayerCounts = z.object({
  ruleset: z.number().int().nonnegative(),
  app_vs_itself: z.number().int().nonnegative(),
  intuition: z.number().int().nonnegative(),
});
const count = () => z.number().int().nonnegative();
const StatusCounts = z.object({
  new: count(),
  at_verification: count(),
  confirmed: count(),
  not_confirmed: count(),
  dismissed: count(),
}) satisfies z.ZodType<Record<LeadInboxStatus, number>>;

export const LeadInbox = named(
  'LeadInbox',
  z.object({
    groups: z.array(LeadGroup),
    /** Groups per status (with the layer filter applied) and per layer (with the status filter applied): the chips. */
    counts: z.object({ status: StatusCounts, layer: LayerCounts }),
    /**
     * Whether a ruleset rule can be turned off for the project from the inbox; `reason` says why not. Off until control
     * has the ruleset setting.
     */
    disable_rule: z.object({ available: z.boolean(), reason: z.string().nullable() }),
  }),
  "A project's leads from every oracle layer, grouped, for the Leads inbox.",
);
export type LeadInbox = z.infer<typeof LeadInbox>;

export const LeadActionRequest = named(
  'LeadActionRequest',
  z.object({
    /**
     * promote: send to verification (a warning is promoted in the engine; a lead held back by the cap is verified
     * anyway). dismiss: never verify it; a warning's dismissal is told to the engine. A lead at verification or decided
     * can't be dismissed.
     */
    action: z.enum(['promote', 'dismiss']),
    lead_ids: z.array(z.string().min(1).max(128)).min(1).max(200),
  }),
);
export type LeadActionRequest = z.infer<typeof LeadActionRequest>;

export const LeadActionResult = named('LeadActionResult', z.object({ items: z.array(LeadItem) }));
export type LeadActionResult = z.infer<typeof LeadActionResult>;

/** The sidebar's counts for a project. */
export const NavCounts = named(
  'NavCounts',
  z.object({
    /** Leads groups with status `new`, as the inbox counts them. */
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
    /** Leads raised in the window, per oracle layer. */
    leads_by_layer: LayerCounts,
  }),
);
export type EngineCost = z.infer<typeof EngineCost>;
