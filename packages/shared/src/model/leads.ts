// The Leads inbox (dashboard › Leads): every lead the engine raised for a project, whatever its oracle layer, grouped
// by what it is about, with where each one is (new, at verification, confirmed, not confirmed, dismissed). Leads are
// never findings: a lead sent to verification becomes one, and Findings shows it from then on. Also the sidebar's
// counts (new leads, open findings).
import { z } from 'zod';
import { id, named, Timestamp } from '../common.js';
import { Lead, OracleLayer } from '../engine/lead.js';
import { LeadV2, Verdict } from '../engine/results.js';
import type { RouteDef } from '../route-def.js';
import { FindingStatus, SEVERITIES, Severity } from './findings.js';
import { Unknown } from './known.js';
import { RunChecker } from './runs.js';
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

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * A lead's group: the screen it is about, the rule (or question) that judged it and what it measured, plus, for a
 * change, the element acted on. The engine raises the same lead again from every fact that shows it; one group is one
 * bug, so the leads after the first are sightings of its finding (control), and one row of the Leads inbox.
 */
export function leadGroupKey(lead: Lead): string {
  const b = lead.before;
  const screen = b.screen_id ?? b.state_id ?? `name:${words(b.screen_name ?? '')}`;
  const o = lead.oracle;
  const rule = o.layer === 'ruleset' ? `rule:${o.rule_id}` : o.layer === 'intuition' ? `intuition:${words(o.question)}` : o.layer;
  const element = lead.evidence.after ? (lead.action.element?.element_id ?? words(lead.action.target ?? '')) : '';
  return [screen, b.overlay ?? '', rule, lead.observed.measurement.metric, element].join('|');
}

/** A short stable hash (FNV-1a, 2 x 32 bits) for group keys; not for anything secret. */
function shortHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

const severityRank = (s: Severity | null) => (s ? SEVERITIES.indexOf(s) : SEVERITIES.length);

/** Observations grouped by subject and status, each group's items newest first; its severity is the worst one's. */
export function groupLeads(items: readonly LeadItem[]): LeadGroup[] {
  const newer = (a: LeadItem, b: LeadItem) => b.lead.raised_at.localeCompare(a.lead.raised_at) || a.lead_id.localeCompare(b.lead_id);
  const byKey = new Map<string, { newest: LeadItem; oldest: LeadItem; items: LeadItem[] }>();
  for (const it of items) {
    const key = `${it.lead.oracle.layer}:${shortHash(`${leadGroupKey(it.lead)}\u0000${it.status}`)}`;
    const g = byKey.get(key);
    if (!g) {
      byKey.set(key, { newest: it, oldest: it, items: [it] });
      continue;
    }
    g.items.push(it);
    if (newer(it, g.newest) < 0) g.newest = it;
    if (newer(it, g.oldest) > 0) g.oldest = it;
  }
  return [...byKey].map(([key, { newest, oldest, items: list }]) => {
    const sorted = [...list].sort(newer);
    const severity = sorted.reduce<Severity | null>((worst, it) => {
      const s = it.lead.severity ?? null;
      return severityRank(s) < severityRank(worst) ? s : worst;
    }, null);
    return {
      key,
      layer: newest.lead.oracle.layer,
      status: newest.status,
      title: newest.lead.observed.effect,
      severity,
      observations: sorted.length,
      first_raised_at: oldest.lead.raised_at,
      last_raised_at: newest.lead.raised_at,
      items: sorted,
    };
  });
}

/** Newest observation first; or most severe first (unjudged last), then newest. */
export function sortLeadGroups(groups: readonly LeadGroup[], sort: LeadSort): LeadGroup[] {
  const newest = (a: LeadGroup, b: LeadGroup) => b.last_raised_at.localeCompare(a.last_raised_at) || a.key.localeCompare(b.key);
  return [...groups].sort(sort === 'severity' ? (a, b) => severityRank(a.severity) - severityRank(b.severity) || newest(a, b) : newest);
}

export interface LeadInboxQuery {
  status: LeadInboxStatus;
  layer?: OracleLayer | undefined;
  sort: LeadSort;
}

/** The inbox from its items: the groups asked for, and the chip counts (each under the other filter). */
export function buildLeadInbox(items: readonly LeadItem[], q: LeadInboxQuery, disableRule: LeadInbox['disable_rule']): LeadInbox {
  const groups = groupLeads(items);
  const status = { new: 0, at_verification: 0, confirmed: 0, not_confirmed: 0, dismissed: 0 };
  const layer = { ruleset: 0, app_vs_itself: 0, intuition: 0 };
  for (const g of groups) {
    if (!q.layer || g.layer === q.layer) status[g.status]++;
    if (g.status === q.status) layer[g.layer]++;
  }
  const shown = groups.filter((g) => g.status === q.status && (!q.layer || g.layer === q.layer));
  return { groups: sortLeadGroups(shown, q.sort), counts: { status, layer }, disable_rule: disableRule };
}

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
    /** Oldest first. Leads with the same `lead.key` are about the same defect. */
    leads: z.array(SentLead),
    /** Why the leads of a checker could not be read last time; empty when every checker answered. */
    waiting: z.array(z.object({ checker: RunChecker, unknown: Unknown })),
  }),
  "A project's leads as their checkers sent them: gate, sightings and the verdict of the last check.",
);
export type SentLeads = z.infer<typeof SentLeads>;

// The routes live here, next to their shapes, and are spread into API_ROUTES (api.ts imports this file, so the
// prefix is spelled out rather than imported).
const v1 = (p: string) => `/api/v1${p}`;
const project = z.object({ project_id: id('project') });

export const LEAD_ROUTES = [
  {
    method: 'get',
    path: v1('/projects/{project_id}/leads'),
    operationId: 'listLeads',
    summary: 'The Leads inbox: leads from every oracle layer, grouped, by status (default: new) and layer',
    tag: 'findings',
    params: project,
    query: z.object({ status: LeadInboxStatus.default('new'), layer: OracleLayer.optional(), sort: LeadSort.default('newest') }),
    response: LeadInbox,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/leads/sent'),
    operationId: 'listSentLeads',
    summary: 'The leads as their checkers sent them: held or passed, sightings, and the verdict of the last check',
    tag: 'findings',
    params: project,
    response: SentLeads,
  },
  {
    method: 'post',
    path: v1('/projects/{project_id}/leads/actions'),
    operationId: 'leadAction',
    summary: 'Send leads to verification, or dismiss them',
    tag: 'findings',
    params: project,
    body: LeadActionRequest,
    response: LeadActionResult,
  },
  {
    method: 'get',
    path: v1('/projects/{project_id}/nav-counts'),
    operationId: 'getNavCounts',
    summary: "The sidebar's counts: new leads and open findings",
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
    summary: 'API spend, brain tokens and perception CPU time per confirmed bug, and leads per layer, over the last days',
    tag: 'usage',
    params: project,
    query: z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }),
    response: EngineCost,
  },
] as const satisfies readonly RouteDef[];
