// HTTP handlers for the leads as sent (/projects/{id}/leads/sent), the sidebar's counts (/nav-counts) and the routes
// of the older inbox (/projects/{id}/leads, /leads/actions), which stay in the API and read empty.
// Typed against the part of control they use, not http/app.ts: that module imports the handler table, which spreads
// these in (an import cycle).
import type { ApiHandlerTable, SentLead, Unknown } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { StoredLead } from '../store/leads.js';
import type { RawStore } from '../store/raw.js';
import { notFound } from '../util/errors.js';
import { olderInbox, openFindings, openLeadKeys } from './inbox.js';
import { shownGate } from './warnings.js';

/** What the Leads handlers read of control (Control has all of it). */
interface InboxControl {
  db: Db;
  store: Pick<RawStore, 'project' | 'leads'>;
  checkerHost: { engineWaiting(): Unknown | null };
}

/** One stored lead as the dashboard reads it: as sent, with the verdict of its last judged check and why a check waits. */
function sentLead(leads: RawStore['leads'], s: StoredLead): SentLead {
  const checks = leads.checksOf(s.project_id, s.lead_id);
  const gate = shownGate(s.lead);
  return {
    lead_id: s.lead_id,
    checker: s.checker,
    run_id: s.run_id,
    status: s.status,
    status_reason: s.status_reason,
    gate: { held: gate.held, reason: gate.reason },
    verdict: checks.findLast((c) => c.verdict)?.verdict?.verdict ?? null,
    waiting: checks.at(-1)?.waiting ?? null,
    received_at: s.received_at,
    updated_at: s.updated_at,
    lead: s.lead,
  };
}

export const leadHandlers = {
  /** Every lead of the project as sent, oldest first; nothing is grouped or derived here. */
  listSentLeads: (ctl, { params }) => {
    ctl.store.project(params.project_id);
    const waiting = ctl.checkerHost.engineWaiting();
    return {
      leads: ctl.store.leads.list(params.project_id).map((s) => sentLead(ctl.store.leads, s)),
      waiting: waiting ? [{ checker: 'engine' as const, unknown: waiting }] : [],
    };
  },
  listLeads: (ctl, { params }) => {
    ctl.store.project(params.project_id);
    return olderInbox();
  },
  // The older inbox holds no lead, so no lead named to it is known.
  leadAction: (ctl, { params, body }) => {
    ctl.store.project(params.project_id);
    throw notFound('lead', body.lead_ids[0] ?? '');
  },
  getNavCounts: (ctl, { params }) => {
    ctl.store.project(params.project_id);
    return {
      leads_new: openLeadKeys(ctl.store.leads, params.project_id),
      findings_open: openFindings(ctl.db, params.project_id),
    };
  },
} satisfies Pick<ApiHandlerTable<InboxControl>, 'listSentLeads' | 'listLeads' | 'leadAction' | 'getNavCounts'>;
