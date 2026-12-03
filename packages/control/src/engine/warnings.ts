// A held gate of a lead as sent, as the inbox shows it.
import type { LeadV2 } from '@roverqa/shared';

/** The gate reason of a warning lead: nobody could say what the element should do. */
export const WARNING_GATE_REASON = 'expectation_unknown';
/** What the inbox says of a warning lead. */
export const NOT_SURE_CLICKABLE = 'not sure this is clickable';

/** The gate of a lead as the inbox shows it: passed, or held with the reason the checker sent. */
export interface ShownGate {
  held: boolean;
  /** The reason as sent; null for a lead that passed. */
  reason: string | null;
  /** The words for people when the reason has some of its own; null otherwise (the reason is shown as sent). */
  text: string | null;
}

export function shownGate(lead: Pick<LeadV2, 'gate'>): ShownGate {
  if (lead.gate.type === 'passed') return { held: false, reason: null, text: null };
  return { held: true, reason: lead.gate.reason, text: lead.gate.reason === WARNING_GATE_REASON ? NOT_SURE_CLICKABLE : null };
}
