// The dashboard's "Unusual behaviour" list: app-versus-itself leads (warnings) as control stores them, in the API's
// words. Filing and dismissing go through EngineLeads (engine/leads.ts).
import { leadKind, type Warning, type WarningStatus } from '@roverqa/shared';
import type { EngineLeads, StoredLead, StoredLeadStatus } from './leads.js';

const VIEW_STATUS: Record<StoredLeadStatus, WarningStatus> = {
  warning: 'open',
  suspect: 'promoted',
  dismissed: 'dismissed',
  unmapped: 'unmapped',
  // Never a warning's: an open warning isn't verified, and a filed one is never capped.
  capped: 'open',
};
const STORED_STATUS: Record<WarningStatus, StoredLeadStatus> = {
  open: 'warning',
  promoted: 'suspect',
  dismissed: 'dismissed',
  unmapped: 'unmapped',
};

export function warningView(s: StoredLead): Warning {
  return {
    lead_id: s.lead.id,
    project_id: s.lead.project_id,
    status: VIEW_STATUS[s.status],
    finding_id: s.finding_id,
    note: s.note,
    pulled_at: s.pulled_at,
    dismissal: s.dismissal,
    lead: s.lead,
  };
}

/** A project's warnings with this status, oldest first. Suspects (ruleset and intuition leads) are not listed. */
export function listWarnings(leads: Pick<EngineLeads, 'list'>, projectId: string, status: WarningStatus): Warning[] {
  return leads
    .list(projectId, STORED_STATUS[status])
    .filter((s) => leadKind(s.lead) === 'warning')
    .map(warningView);
}
