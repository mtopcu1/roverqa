// What the Leads page shows, as plain functions: the name of each oracle, the filter chips, which of Check and
// Dismiss apply to a lead, confidence words, and where an old Unusual behaviour link goes now. A lead is shown as it
// was sent: nothing here groups leads or works out a status.
import type { SentLead } from '@roverqa/shared';

/** Who raised a lead: a written rule, the app compared with its own history, or a claim of the agent. */
export const ORACLE_LABEL: Record<SentLead['lead']['oracle'], string> = { rule: 'Rule', history: 'History', claim: 'Claim' };

/** The filter chips: every lead, the open ones, or the ones their checker held back (warnings). */
export const LEAD_FILTERS = ['all', 'open', 'warnings'] as const;
export type LeadFilter = (typeof LEAD_FILTERS)[number];

export const FILTER_LABEL: Record<LeadFilter, string> = { all: 'All', open: 'Open', warnings: 'Warnings' };

/** The filter named in the URL (`?show=`); All when it names none. */
export const leadFilter = (show: string | null): LeadFilter => LEAD_FILTERS.find((f) => f === show) ?? 'all';

export function shownLeads(leads: readonly SentLead[], filter: LeadFilter): SentLead[] {
  return leads.filter((l) => (filter === 'open' ? l.status === 'open' : filter === 'warnings' ? l.gate.held : true));
}

/**
 * What a user may ask for a lead. Nothing for a lead kept read only. Check: not for a held, dismissed or closed lead
 * (control refuses those), and not while it is being checked. Dismiss: not for a dismissed or closed lead.
 */
export function leadActions(l: Pick<SentLead, 'status' | 'gate' | 'read_only'>): { check: boolean; dismiss: boolean } {
  const over = l.status === 'dismissed' || l.status === 'closed';
  return { check: !l.read_only && !over && !l.gate.held && l.status !== 'checking', dismiss: !l.read_only && !over };
}

/** Confidence in words, from the score: High (0.8+), Medium (0.5+), Low. */
export function confidenceLevel(score: number): 'High' | 'Medium' | 'Low' {
  return score >= 0.8 ? 'High' : score >= 0.5 ? 'Medium' : 'Low';
}

/** "identity_match:0.82" → "identity match (0.82)". */
export function reasonText(code: string): string {
  const [name, value] = code.split(':');
  return `${(name ?? code).replace(/_/g, ' ')}${value ? ` (${value})` : ''}`;
}

/** Where an old Unusual behaviour link (`/warnings`) goes: the Leads page, on its warnings. */
export const WARNINGS_HREF = '/leads?show=warnings';
