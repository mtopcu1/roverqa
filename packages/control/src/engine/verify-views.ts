// What control shows of the checks of a lead (engine/verification.ts), as stored and as sent. And, for a finding of
// before the checks of leads: the report its verification stored then, which every view of that finding still shows
// (the page, the issue, the PDF). Control asks nobody for such a report again and writes no new one.
import {
  FINDING_VERIFICATION_STATES,
  type Finding,
  type FindingVerification,
  type ReproStep,
  type Verdict as SentVerdict,
  type Unknown,
  VerifyPlan,
  VerifyReport,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { type VerificationReport, verificationReport } from '../findings/verification-report.js';
import type { LeadStatus, LeadStore, StoredLeadCheck, StoredLeadPlan } from '../store/leads.js';
import { one, type RowOf } from '../store/rows.js';

const sameSteps = (x: readonly ReproStep[], y: readonly ReproStep[]) =>
  x.length === y.length && x.every((s, i) => s.instruction === y[i]?.instruction && !!s.trigger === !!y[i]?.trigger);

/** The report stored for a finding verified before the checks of leads, as every view shows it; null when it has none. */
export function storedEngineReport(db: Db, f: Finding): VerificationReport | null {
  const r = one<Pick<RowOf<'engine_verifications'>, 'report_json'>>(
    db,
    'SELECT report_json FROM engine_verifications WHERE finding_id = ?',
    f.id,
  );
  const report = r?.report_json ? VerifyReport.safeParse(JSON.parse(r.report_json)) : null;
  return report?.success ? engineReport(f, report.data) : null;
}

/**
 * What every view shows of a finding the engine verified: the attempts of the round that decided, and the shortest
 * steps that reproduce (the full recorded path for reference). Without shortest steps, or with a verified analysis
 * that is no longer, the finding's own reading.
 */
export function engineReport(f: Finding, r: VerifyReport): VerificationReport {
  const base = verificationReport(f);
  const jobs = new Set(r.attempts.map((a) => a.job_id));
  const attempts = jobs.size ? f.repro_attempts.filter((a) => jobs.has(a.job_id) && a.outcome !== null) : base.attempts;
  const shortest = r.shortest_steps;
  const full = r.full_path?.map((s) => s.step) ?? [];
  // A verified analysis (a user asked to minimise it) wins when it is no longer than the engine's shortest steps.
  const analysed = base.short && (!shortest.length || base.path.length <= shortest.length);
  return {
    ...base,
    attempts,
    reproduced: attempts.filter((a) => a.outcome === 'reproduced').length,
    ...(shortest.length && !analysed
      ? {
          path: shortest,
          short: true,
          recorded: null,
          fullPath: full.length && !sameSteps(full, shortest) ? full : base.fullPath,
        }
      : {}),
  };
}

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
 * The verification of a finding from before the checks of leads, as the API shows it (getFindingVerification): the
 * stored state, the strategies of the stored plan and the stored report. Read only: nothing is asked of the engine.
 */
export function findingVerificationView(db: Db, findingId: string): FindingVerification {
  const r = one<RowOf<'engine_verifications'>>(db, 'SELECT * FROM engine_verifications WHERE finding_id = ?', findingId);
  const base = { finding_id: findingId, plan_id: null, strategies: [], report: null, error: null };
  if (!r) return { ...base, state: 'none', updated_at: null };
  const state = FINDING_VERIFICATION_STATES.find((s) => s === r.state && s !== 'none') ?? 'failed';
  const plan = r.plan_json ? VerifyPlan.safeParse(JSON.parse(r.plan_json)) : null;
  const stored = r.report_json ? VerifyReport.safeParse(JSON.parse(r.report_json)) : null;
  return {
    ...base,
    state,
    plan_id: r.plan_id,
    strategies: plan?.success ? plan.data.strategies : [],
    report: stored?.success ? stored.data : null,
    error: r.error,
    updated_at: r.updated_at,
  };
}
