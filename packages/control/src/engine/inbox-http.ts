// HTTP handlers for the Leads inbox (/projects/{id}/leads, /leads/actions) and the sidebar's counts (/nav-counts).
// Typed against the part of control they use, not http/app.ts: that module imports the handler table, which spreads
// these in (an import cycle).
import type { ApiHandlerTable, SentLead, Unknown } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { StoredLead } from '../store/leads.js';
import type { RawStore } from '../store/raw.js';
import { inboxItems, leadInbox, newLeadGroups, openFindings } from './inbox.js';
import type { EngineLeads } from './leads.js';
import { shownGate } from './warnings.js';

/** What the Leads handlers read of control (Control has all of it). */
interface InboxControl {
  db: Db;
  store: Pick<RawStore, 'project' | 'leads'>;
  checkerHost: { engineWaiting(): Unknown | null };
  engineLeads: Pick<EngineLeads, 'all' | 'verify' | 'dismissLead'>;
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
  listLeads: (ctl, { params, query }) => {
    ctl.store.project(params.project_id);
    return leadInbox(ctl.db, ctl.engineLeads.all(params.project_id), query);
  },
  /** One lead after the other, in the order asked; the first that can't be done stops the rest (409 or 404). */
  leadAction: async (ctl, { params, body }) => {
    ctl.store.project(params.project_id);
    const done = [];
    for (const id of new Set(body.lead_ids)) {
      done.push(
        body.action === 'promote'
          ? await ctl.engineLeads.verify(params.project_id, id)
          : await ctl.engineLeads.dismissLead(params.project_id, id),
      );
    }
    return { items: inboxItems(ctl.db, done) };
  },
  getNavCounts: (ctl, { params }) => {
    ctl.store.project(params.project_id);
    return {
      leads_new: newLeadGroups(ctl.db, ctl.engineLeads.all(params.project_id)),
      findings_open: openFindings(ctl.db, params.project_id),
    };
  },
} satisfies Pick<ApiHandlerTable<InboxControl>, 'listSentLeads' | 'listLeads' | 'leadAction' | 'getNavCounts'>;
