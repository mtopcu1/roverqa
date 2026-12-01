// HTTP handlers for the Leads inbox (/projects/{id}/leads, /leads/actions) and the sidebar's counts (/nav-counts).
// Typed against the part of control they use, not http/app.ts: that module imports the handler table, which spreads
// these in (an import cycle).
import type { ApiHandlerTable } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { RawStore } from '../store/raw.js';
import { inboxItems, leadInbox, newLeadGroups, openFindings } from './inbox.js';
import type { EngineLeads } from './leads.js';

/** What the Leads handlers read of control (Control has all of it). */
interface InboxControl {
  db: Db;
  store: Pick<RawStore, 'project'>;
  engineLeads: Pick<EngineLeads, 'all' | 'verify' | 'dismissLead'>;
}

export const leadHandlers = {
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
} satisfies Pick<ApiHandlerTable<InboxControl>, 'listLeads' | 'leadAction' | 'getNavCounts'>;
