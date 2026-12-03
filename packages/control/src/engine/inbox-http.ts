// HTTP handlers for the leads of a project (/projects/{id}/leads), what a person does with them (/leads/actions) and
// the sidebar's counts (/nav-counts). The list is the leads as sent, after the leads stored before them, which are
// read only (stored-before.ts).
// Typed against the part of control they use, not http/app.ts: that module imports the handler table, which spreads
// these in (an import cycle).
import type { ApiHandlerTable, SentLead, Unknown } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { StoredLead } from '../store/leads.js';
import type { RawStore } from '../store/raw.js';
import { ControlError, conflict, notFound } from '../util/errors.js';
import { openFindings, openLeadKeys } from './inbox.js';
import { leadsOfBefore } from './stored-before.js';
import { leadChecks } from './verification.js';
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
    finding_id: s.finding_id,
    read_only: false,
    received_at: s.received_at,
    updated_at: s.updated_at,
    lead: s.lead,
  };
}

export const leadHandlers = {
  /** Every lead of the project, oldest first: the ones stored before, then the leads as sent. Nothing is grouped or derived. */
  listLeads: (ctl, { params }) => {
    ctl.store.project(params.project_id);
    const waiting = ctl.checkerHost.engineWaiting();
    return {
      leads: [
        ...leadsOfBefore(ctl.db, params.project_id),
        ...ctl.store.leads.list(params.project_id).map((s) => sentLead(ctl.store.leads, s)),
      ],
      waiting: waiting ? [{ checker: 'engine' as const, unknown: waiting }] : [],
    };
  },
  /**
   * Asks for the check of leads, or sets them aside, by the id each was sent with. Every lead is looked at first: an
   * unknown one, one stored before, or one whose check is refused refuses the request, and nothing is changed.
   */
  leadAction: (ctl, { params, body }) => {
    ctl.store.project(params.project_id);
    const checks = leadChecks(ctl.checkerHost);
    if (!checks) throw new ControlError('unavailable', 'the checks of leads are not running yet');
    const before = new Set(leadsOfBefore(ctl.db, params.project_id).map((l) => l.lead_id));
    for (const id of body.lead_ids) {
      const lead = ctl.store.leads.get(params.project_id, id);
      if (!lead && before.has(id)) throw conflict(`lead ${id} was stored before leads were kept as sent: it is read only`);
      if (!lead) throw notFound('lead', id);
      if (body.action === 'check') checks.refusal(lead);
      // A closed lead keeps the reason it was closed with: dismissing it would write over that.
      else if (lead.status === 'closed') throw conflict(`lead ${id} is closed: ${lead.status_reason ?? 'nothing to dismiss'}`);
    }
    for (const id of body.lead_ids) {
      if (body.action === 'check') checks.request(params.project_id, id);
      else checks.dismiss(params.project_id, id);
    }
    return {
      items: body.lead_ids.flatMap((id) => {
        const lead = ctl.store.leads.get(params.project_id, id);
        return lead ? [sentLead(ctl.store.leads, lead)] : [];
      }),
    };
  },
  getNavCounts: (ctl, { params }) => {
    ctl.store.project(params.project_id);
    return {
      leads_new: openLeadKeys(ctl.store.leads, params.project_id),
      findings_open: openFindings(ctl.db, params.project_id),
    };
  },
} satisfies Pick<ApiHandlerTable<InboxControl>, 'listLeads' | 'leadAction' | 'getNavCounts'>;
