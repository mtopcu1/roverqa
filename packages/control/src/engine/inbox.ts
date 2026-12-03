// The Leads inbox (GET /projects/{id}/leads): every lead control pulled from the engine, from all three oracle layers,
// with where it is now. Leads about the same thing (the same oracle basis, screen and element) with the same status
// are one group; its observations are the leads in it. Also the sidebar's counts.
import {
  buildLeadInbox,
  type DefectKey,
  type FindingStatus,
  groupLeads,
  type KeyProblem,
  keyProblems,
  type LeadInbox,
  type LeadInboxQuery,
  type LeadInboxStatus,
  type LeadItem,
  type LeadV2,
  type RunChecker,
  type Unknown,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { LeadStatus, LeadStore } from '../store/leads.js';
import { all, one } from '../store/rows.js';
import type { StoredLead } from './leads.js';
import { type LeadCheckView, leadCheckViews } from './verify-views.js';
import { type ShownGate, shownGate } from './warnings.js';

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

// ---------------------------------------------------------------------------------------------------------------------
// Leads as sent: the one inbox

/** One lead in the inbox: the lead as its checker sent it, where it is, and its checks. */
export interface SentLeadItem {
  lead_id: string;
  checker: RunChecker;
  /** Where the input that triggered it came from; null when control does not hold that input. */
  run_id: string | null;
  job_id: string | null;
  status: LeadStatus;
  status_reason: string | null;
  gate: ShownGate;
  received_at: string;
  updated_at: string;
  lead: LeadV2;
  checks: LeadCheckView[];
}

/** The leads that came with one key: one row of the inbox. The key and the defect key are the checker's own. */
export interface SentLeadGroup {
  key: string;
  /** The defect key of the first lead of the group, as sent. */
  defect_key: DefectKey;
  /** Oldest first. A lead raised from a claim of an agent is in its group like any other. */
  leads: SentLeadItem[];
}

export interface SentLeadInbox {
  /** In the order their first lead arrived. */
  groups: SentLeadGroup[];
  /**
   * Leads whose key and defect key disagree (two keys for one defect, or one key for two defects). Shown, not
   * repaired: control groups by the key as sent and derives none.
   */
  key_problems: KeyProblem[];
  /** Why the leads of a checker could not be read last time; empty when every checker answered. */
  waiting: { checker: RunChecker; unknown: Unknown }[];
}

/** Every lead of a project, grouped by the key it came with. */
export function sentLeadInbox(
  leads: Pick<LeadStore, 'list' | 'checksOf' | 'plansOf'>,
  projectId: string,
  waiting: SentLeadInbox['waiting'] = [],
): SentLeadInbox {
  const stored = leads.list(projectId);
  const groups = new Map<string, SentLeadGroup>();
  for (const s of stored) {
    const item: SentLeadItem = {
      lead_id: s.lead_id,
      checker: s.checker,
      run_id: s.run_id,
      job_id: s.job_id,
      status: s.status,
      status_reason: s.status_reason,
      gate: shownGate(s.lead),
      received_at: s.received_at,
      updated_at: s.updated_at,
      lead: s.lead,
      checks: leadCheckViews(leads, projectId, s.lead_id),
    };
    const group = groups.get(s.lead.key);
    if (group) group.leads.push(item);
    else groups.set(s.lead.key, { key: s.lead.key, defect_key: s.lead.defect_key, leads: [item] });
  }
  return { groups: [...groups.values()], key_problems: keyProblems(stored.map((s) => s.lead)), waiting };
}
