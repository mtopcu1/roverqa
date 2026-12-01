// What the Leads inbox shows, as plain functions: labels, the status path, the measured value against its limit (a
// contrast gauge for contrast rules), confidence words, and where an old Unusual behaviour link goes now.
import type { Lead, LeadGroup, LeadInboxStatus, OracleLayer } from '@roverqa/shared';

export const LAYER_LABEL: Record<OracleLayer, string> = {
  ruleset: 'Ruleset',
  app_vs_itself: 'App vs itself',
  intuition: 'Intuition',
};

export const LAYER_HINT: Record<OracleLayer, string> = {
  ruleset: 'A written rule was broken',
  app_vs_itself: 'The app did something other than it usually does',
  intuition: 'No rule and no history: a judgement',
};

export const STATUS_LABEL: Record<LeadInboxStatus, string> = {
  new: 'New',
  at_verification: 'At verification',
  confirmed: 'Confirmed',
  not_confirmed: 'Not confirmed',
  dismissed: 'Dismissed',
};

export type PathState = 'done' | 'current' | 'pending';
export interface PathStep {
  key: string;
  label: string;
  state: PathState;
}

/** New → At verification → Confirmed (or Not confirmed); a dismissed lead goes New → Dismissed. */
export function statusPath(status: LeadInboxStatus): PathStep[] {
  if (status === 'dismissed')
    return [
      { key: 'new', label: 'New', state: 'done' },
      { key: 'dismissed', label: 'Dismissed', state: 'current' },
    ];
  const order: LeadInboxStatus[] = ['new', 'at_verification', status === 'not_confirmed' ? 'not_confirmed' : 'confirmed'];
  const at = order.indexOf(status);
  return order.map((s, i) => ({ key: s, label: STATUS_LABEL[s], state: i < at ? 'done' : i === at ? 'current' : 'pending' }));
}

/** WCAG relative luminance of `#rrggbb`. */
function luminance(hex: string): number {
  const lin = (i: number) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5);
}

/** WCAG contrast ratio of two `#rrggbb` colours (1 to 21). */
function contrastRatio(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Where a ratio sits on the gauge, 0 to 1: a log scale from 1:1 to 21:1, so 3, 4.5 and 7 spread out. */
export const gaugePos = (ratio: number) => Math.min(1, Math.max(0, Math.log(ratio) / Math.log(21)));

export interface ContrastView {
  ratio: number;
  limit: number | null;
  passes: boolean | null;
  foreground: string | null;
  background: string | null;
}

/** A contrast lead: the ratio (measured, else worked out from the colours) and the rule's limit. */
export function contrastView(lead: Lead): ContrastView | null {
  const m = lead.observed.measurement;
  const colors = m.colors ?? null;
  const isContrast = /contrast/.test(m.metric) || !!colors;
  if (!isContrast) return null;
  const ratio = typeof m.value === 'number' ? m.value : colors ? contrastRatio(colors.foreground, colors.background) : null;
  if (ratio === null) return null;
  const limit = lead.oracle.layer === 'ruleset' ? lead.oracle.limit.value : null;
  return {
    ratio,
    limit,
    passes: limit === null ? null : ratio >= limit,
    foreground: colors?.foreground ?? null,
    background: colors?.background ?? null,
  };
}

export interface LimitView {
  metric: string;
  value: string;
  unit: string | null;
  /** Numeric value and limit, for the bar; null when either isn't a number. */
  bar: { value: number; limit: number; max: number } | null;
  limit: string | null;
}

/** The measured value, and the rule's limit when it has one. */
export function limitView(lead: Lead): LimitView | null {
  const m = lead.observed.measurement;
  if (m.value === null) return null;
  const metric = m.metric.replace(/_/g, ' ');
  const lim = lead.oracle.layer === 'ruleset' ? lead.oracle.limit : null;
  const bar =
    lim && typeof m.value === 'number' ? { value: m.value, limit: lim.value, max: Math.max(m.value, lim.value) * 1.15 || 1 } : null;
  return {
    metric,
    value: String(m.value),
    unit: m.unit,
    bar,
    limit: lim ? `${lim.value}${lim.unit ? ` ${lim.unit}` : ''}` : null,
  };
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

/** The element a lead is about, for people. */
export function elementText(lead: Lead): string {
  return lead.action.target ?? lead.action.element?.element_id ?? 'No element';
}

export function actionText(lead: Lead): string {
  return lead.action.instruction ?? `${lead.action.kind}${lead.action.target ? ` ${lead.action.target}` : ''}`;
}

export const screenText = (lead: Lead) =>
  `${lead.before.screen_name ?? 'Unknown screen'}${lead.before.overlay ? ` (${lead.before.overlay})` : ''}`;

/** The newest observation, the one Send to verification sends. */
export const newestItem = (g: LeadGroup) => g.items[0];

/** What a user may do with a group in this status. */
export function groupActions(g: Pick<LeadGroup, 'status'>): { verify: boolean; dismiss: boolean } {
  return { verify: g.status === 'new' || g.status === 'dismissed', dismiss: g.status === 'new' };
}

/** Where an old Unusual behaviour link (`/warnings?status=…`) goes in the Leads inbox: the app-vs-itself layer. */
export function warningsRedirect(search: string): string {
  const status = new URLSearchParams(search).get('status');
  const to = status === 'promoted' ? 'at_verification' : status === 'dismissed' ? 'dismissed' : null;
  const q = new URLSearchParams({ layer: 'app_vs_itself' });
  if (to) q.set('status', to);
  return `/leads?${q.toString()}`;
}
