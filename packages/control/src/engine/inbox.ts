// The Leads inbox (GET /projects/{id}/leads): every lead control pulled from the engine, from all three oracle layers,
// with where it is now. Leads about the same thing (the same oracle basis, screen and element) with the same status
// are one group; its observations are the leads in it. Also the sidebar's counts.
import {
  buildLeadInbox,
  type FindingStatus,
  groupLeads,
  type LeadInbox,
  type LeadInboxQuery,
  type LeadInboxStatus,
  type LeadItem,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, one } from '../store/rows.js';
import type { StoredLead } from './leads.js';

/** Why the inbox can't turn a rule off yet: control has no ruleset setting per project. */
export const DISABLE_RULE_UNAVAILABLE = 'Turning a rule off for a project needs the ruleset setting, which this control does not have yet.';

/** Finding statuses where verification is still going (the Findings page's suspect and repro groups). */
const VERIFYING: ReadonlySet<FindingStatus> = new Set([
  'suspect',
  'unconfirmed',
  'flaky',
  'not_reproduced',
  'inconclusive',
  'repro_queued',
  'repro_running',
  'reproduced',
]);
/**
 * Finding statuses where verification confirmed the bug. A duplicate counts: it matched a bug found before, so the lead
 * was right. (A duplicate whose head is known takes the head's status: see findingStatuses.)
 */
const CONFIRMED: ReadonlySet<FindingStatus> = new Set(['confirmed', 'filed', 'finished', 'duplicate']);
/** Open findings, as the sidebar counts them: being verified or confirmed, not filed yet. */
export const OPEN_FINDING_STATUSES: readonly FindingStatus[] = [...VERIFYING, 'confirmed'];

/** Where a stored lead is, as the inbox shows it. `finding` is its finding's status, when it has one. */
export function inboxStatus(s: Pick<StoredLead, 'status'>, finding: FindingStatus | null): LeadInboxStatus {
  switch (s.status) {
    case 'warning':
    case 'capped':
      return 'new';
    case 'dismissed':
      return 'dismissed';
    case 'unmapped':
      return 'at_verification';
    case 'suspect':
      if (!finding || VERIFYING.has(finding)) return 'at_verification';
      return CONFIRMED.has(finding) ? 'confirmed' : 'not_confirmed';
  }
}

/** Reads a project's stored leads into inbox items, each with its finding's status. */
export function inboxItems(db: Db, stored: readonly StoredLead[]): LeadItem[] {
  const findingStatus = findingStatuses(db, stored);
  return stored.map((s) => {
    const finding = s.finding_id ? (findingStatus.get(s.finding_id) ?? null) : null;
    return {
      lead_id: s.lead.id,
      project_id: s.lead.project_id,
      status: inboxStatus(s, finding),
      finding_id: s.finding_id,
      finding_status: finding,
      note: s.note,
      pulled_at: s.pulled_at,
      dismissal: s.dismissal,
      lead: s.lead,
    };
  });
}

/** The inbox for a project's stored leads. */
export function leadInbox(db: Db, stored: readonly StoredLead[], q: LeadInboxQuery): LeadInbox {
  return buildLeadInbox(inboxItems(db, stored), q, { available: false, reason: DISABLE_RULE_UNAVAILABLE });
}

/** New lead groups in a project, all layers: the sidebar's Leads count. */
export function newLeadGroups(db: Db, stored: readonly StoredLead[]): number {
  return groupLeads(inboxItems(db, stored)).filter((g) => g.status === 'new').length;
}

/** Findings being verified or confirmed: the sidebar's Findings count. */
export function openFindings(db: Db, projectId: string): number {
  const marks = OPEN_FINDING_STATUSES.map(() => '?').join(', ');
  return (
    one<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM findings WHERE project_id = ? AND status IN (${marks})`,
      projectId,
      ...OPEN_FINDING_STATUSES,
    )?.n ?? 0
  );
}

function findingStatuses(db: Db, stored: readonly StoredLead[]): Map<string, FindingStatus> {
  const ids = [...new Set(stored.flatMap((s) => (s.finding_id ? [s.finding_id] : [])))];
  const out = new Map<string, FindingStatus>();
  // SQLite allows 999 bound values per statement by default: ask in chunks.
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    // A sighting's finding is a duplicate of its group's finding: the lead is where that one is.
    const rows = all<{ id: string; status: FindingStatus }>(
      db,
      `SELECT f.id, COALESCE(CASE WHEN f.status = 'duplicate' THEN h.status END, f.status) AS status
         FROM findings f LEFT JOIN findings h ON h.id = f.duplicate_of
         WHERE f.id IN (${chunk.map(() => '?').join(', ')})`,
      ...chunk,
    );
    for (const r of rows) out.set(r.id, r.status);
  }
  return out;
}
