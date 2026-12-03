// The Leads inbox: every lead of a project as its checker sent it, grouped by the key it came with, with where it is
// and its checks. Also the sidebar's counts.
import {
  type DefectKey,
  type FindingStatus,
  type KeyProblem,
  keyProblems,
  type LeadInbox,
  type LeadV2,
  type RunChecker,
  type Unknown,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { LeadStatus, LeadStore } from '../store/leads.js';
import { one } from '../store/rows.js';
import { type LeadCheckView, leadCheckViews } from './verify-views.js';
import { type ShownGate, shownGate } from './warnings.js';

/** Open findings, as the sidebar counts them: being verified or confirmed, not filed yet. */
export const OPEN_FINDING_STATUSES: readonly FindingStatus[] = [
  'suspect',
  'unconfirmed',
  'flaky',
  'not_reproduced',
  'inconclusive',
  'repro_queued',
  'repro_running',
  'reproduced',
  'confirmed',
];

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

/** Why the older inbox reads empty and takes no action. */
const OLDER_INBOX_CLOSED = 'This inbox is closed: leads are listed, checked and dismissed as their checker sent them (the leads as sent).';

/**
 * The older inbox (the `listLeads` route), which grouped leads by a key computed here. Nothing is computed any more,
 * so it has no groups; the route stays until the API drops it.
 */
export function olderInbox(): LeadInbox {
  return {
    groups: [],
    counts: {
      status: { new: 0, at_verification: 0, confirmed: 0, not_confirmed: 0, dismissed: 0 },
      layer: { ruleset: 0, app_vs_itself: 0, intuition: 0 },
    },
    disable_rule: { available: false, reason: OLDER_INBOX_CLOSED },
  };
}

/** The keys, as sent, that have a lead nobody checked or dismissed yet: the sidebar's Leads count. */
export function openLeadKeys(leads: Pick<LeadStore, 'list'>, projectId: string): number {
  return new Set(
    leads
      .list(projectId)
      .filter((s) => s.status === 'open')
      .map((s) => s.lead.key),
  ).size;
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
