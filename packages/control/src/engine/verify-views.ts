// What control shows of the checks of a lead (engine/verification.ts), as stored and as sent.
import type { FindingCheck, FindingVerification, Verdict as SentVerdict, Unknown } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { LeadStatus, LeadStore, StoredLeadCheck, StoredLeadPlan } from '../store/leads.js';
import { one } from '../store/rows.js';
import { verificationOfBefore } from './stored-before.js';

// ---------------------------------------------------------------------------------------------------------------------
// Leads as sent: the checks of a lead

/**
 * One check of a lead, as stored: its plans as the checker sent them, why it waits, and its verdict as sent, with
 * the judgement of every attempt. Nothing here is computed from them.
 */
export interface LeadCheckView extends StoredLeadCheck {
  plans: Pick<StoredLeadPlan, 'plan_id' | 'plan' | 'job_id' | 'job_end' | 'created_at'>[];
}

/** The checks of a lead, oldest first. */
export function leadCheckViews(leads: Pick<LeadStore, 'checksOf' | 'plansOf'>, projectId: string, leadId: string): LeadCheckView[] {
  return leads.checksOf(projectId, leadId).map((check) => ({
    ...check,
    plans: leads.plansOf(check.id).map((p) => ({
      plan_id: p.plan_id,
      plan: p.plan,
      job_id: p.job_id,
      job_end: p.job_end,
      created_at: p.created_at,
    })),
  }));
}

/** The status a lead takes from the verdict of its check, one to one. Could not check: open again, with the reason. */
export const STATUS_OF: Record<SentVerdict['verdict']['type'], LeadStatus> = {
  reproduced: 'reproduced',
  not_reproduced: 'not_reproduced',
  flaky: 'flaky',
  could_not_check: 'open',
};

/** A reason as sent, in one line: the reason code and the detail when there is one. */
export const reasonText = (u: Unknown) => (u.detail ? `${u.reason}: ${u.detail}` : u.reason);

/** The persona a check replays as: that of the job the lead came from, while the project still has it; else the project's first. */
export function checkPersona(
  store: { project(id: string): { personas: { id: string }[] }; leads: Pick<LeadStore, 'get'> },
  db: Db,
  check: StoredLeadCheck,
): string | null {
  const personas = store.project(check.project_id).personas;
  const from = store.leads.get(check.project_id, check.lead_id)?.job_id ?? null;
  const seen = from ? (one<{ persona_id: string }>(db, 'SELECT persona_id FROM jobs WHERE id = ?', from)?.persona_id ?? null) : null;
  return personas.find((p) => p.id === seen)?.id ?? personas[0]?.id ?? null;
}

/**
 * The verification of a finding, as the API shows it (getFindingVerification): the checks of the leads it was made
 * of, oldest first, each with the strategies of its plans and its verdict as sent. A finding verified before leads
 * were kept as sent shows what was stored then (stored-before.ts); a finding no lead was checked for has no checks.
 */
export function findingVerificationView(
  db: Db,
  leads: Pick<LeadStore, 'ofFinding' | 'checksOf' | 'plansOf'>,
  findingId: string,
): FindingVerification {
  const checks = leads.ofFinding(findingId).flatMap((lead) =>
    leads.checksOf(lead.project_id, lead.lead_id).map(
      (check): FindingCheck => ({
        lead_id: lead.lead.id,
        state: check.state,
        waiting: check.waiting,
        strategies: leads.plansOf(check.id).map((p) => p.plan.strategy),
        verdict: check.verdict,
        requested_at: check.requested_at,
        updated_at: check.updated_at,
      }),
    ),
  );
  if (checks.length)
    return { finding_id: findingId, checks: checks.sort((x, y) => x.requested_at.localeCompare(y.requested_at)), read_only: false };
  return verificationOfBefore(db, findingId) ?? { finding_id: findingId, checks: [], read_only: false };
}
