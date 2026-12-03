// What control and the engine's verification say to each other, in each one's words (engine/verification.ts). Pure:
// - the suspect a finding is, for POST /plans;
// - the replay plan of one strategy, for an agent that replays `repro` rather than `verify`;
// - an agent's attempt as a finding's repro attempt, its symptom judged on the trigger's own before/after frames;
// - the engine's report as the finding's verdict and as the one reading every view shows (the issue, the PDF).
import {
  errorMessage,
  FINDING_VERIFICATION_STATES,
  type Finding,
  type FindingVerification,
  isKnownCondition,
  type Lead,
  type ReproAttempt,
  type ReproStep,
  type Verdict as SentVerdict,
  SuspectReport,
  type Unknown,
  type VerifyAttempt,
  VerifyPlan,
  VerifyReport,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { Verdict } from '../findings/pending-verdict.js';
import type { ReproPlan } from '../findings/verification.js';
import { type VerificationReport, verificationReport } from '../findings/verification-report.js';
import type { LeadStatus, LeadStore, StoredLeadCheck, StoredLeadPlan } from '../store/leads.js';
import { one, type RowOf } from '../store/rows.js';
import { sha256Hex } from '../util/ids.js';

/** The suspect a stored finding is: what it was reported with, the engine's lead included when it came from one. */
export function findingSuspect(
  f: Finding,
  jobId: string,
  lead: Lead | null,
): { ok: true; suspect: SuspectReport } | { ok: false; reason: string } {
  const parsed = SuspectReport.safeParse({
    finding_id: f.id,
    project_id: f.project_id,
    job_id: jobId,
    session_id: f.reported_session_id,
    step_id: f.reported_step_id,
    screen_id: f.screen_id,
    kind: f.kind,
    title: f.title,
    severity: f.severity,
    timing: f.timing ?? null,
    expected: f.expected,
    actual: f.actual,
    reported_steps: f.reported_steps,
    symptom_check: f.symptom_check,
    symptom_kind: f.symptom_kind,
    evidence: f.evidence,
    reported_at: f.reported_at,
    gate: f.gate ?? null,
    lead,
  });
  return parsed.success
    ? { ok: true, suspect: parsed.data }
    : { ok: false, reason: `the finding makes no valid suspect: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
}

/**
 * One strategy of a plan as a repro plan: the strategy's path, then the trigger, after the plan's setup. An agent that
 * knows `verify` replays the plan itself; this is what one that predates it replays.
 */
export function strategyReproPlan(f: Finding, plan: VerifyPlan, strategy: number): ReproPlan {
  const s = plan.strategies[strategy];
  if (!s) throw new RangeError(`plan ${plan.id} has no strategy ${strategy}`);
  const timing = plan.conditions.filter(isKnownCondition).find((c) => c.kind === 'response_time');
  return {
    finding_id: f.id,
    path: [...s.path, ...plan.trigger.steps],
    symptom_check: f.symptom_check,
    ...(f.symptom_kind ? { symptom_kind: f.symptom_kind } : {}),
    crop_hint: null,
    attempts: s.attempts,
    reset: plan.target.reset,
    title: f.title,
    expected: f.expected,
    actual: f.actual,
    reported_steps: f.reported_steps,
    purpose: 'confirm',
    hypothesis_id: null,
    setup: plan.setup,
    response_check: timing
      ? {
          kind: timing.expect,
          grace_ms: timing.grace_ms,
          check_ms: timing.check_ms,
          slow_response_ms: timing.slow_response_ms,
          ...(plan.limits.max_host_load ? { max_host_load: plan.limits.max_host_load } : {}),
        }
      : null,
  };
}

const ANSWER = { reproduced: 'yes', not_reproduced: 'no', inconclusive: 'unclear' } as const;

/**
 * An agent's attempt of an engine plan as the finding's repro attempt. Its symptom is judged on the trigger's own
 * frames: the after frame, and for a change-type finding the before frame too, never a step's screenshot.
 */
export function engineReproAttempt(f: Pick<Finding, 'symptom_check' | 'symptom_kind'>, a: VerifyAttempt): ReproAttempt {
  const image = a.evidence.after ?? a.evidence.before;
  const change = f.symptom_kind === 'change';
  const said = a.observed.conditions.map(
    (c) => `${c.kind}: ${c.met === null ? 'could not tell' : c.met ? 'met' : 'not met'}${c.detail ? ` (${c.detail})` : ''}`,
  );
  return {
    id: `rep_${sha256Hex(`engine:${a.job_id}:${a.index}`).slice(0, 24)}`,
    job_id: a.job_id,
    index: a.index,
    mode: 'replay',
    note: `engine plan ${a.plan_id}, strategy ${a.strategy + 1} (${a.strategy_kind})`,
    started_at: a.started_at,
    ended_at: a.ended_at,
    outcome: a.outcome,
    reason: a.reason,
    failed_at_step: null,
    vision_check: image
      ? {
          question: f.symptom_check,
          answer: ANSWER[a.outcome],
          explanation: said.join('; ') || (a.reason ?? a.outcome),
          image,
          before_image: change && a.evidence.after ? a.evidence.before : null,
          kind: change ? 'change' : 'static',
        }
      : null,
  };
}

/** The finding's verdict from the engine's report. */
export function reportVerdict(r: VerifyReport): Verdict {
  const round = r.round ? `, strategy ${r.round.strategy + 1} (${r.round.kind})` : '';
  const reproduced = r.attempts.filter((a) => a.outcome === 'reproduced').length;
  const counted = r.round ? `: ${reproduced}/${r.attempts.length} attempts reproduced` : '';
  return {
    status: r.verdict,
    summary: `engine${round}${counted}: ${r.reason}`,
    reason: r.verdict === 'inconclusive' ? r.reason : null,
  };
}

const sameSteps = (x: readonly ReproStep[], y: readonly ReproStep[]) =>
  x.length === y.length && x.every((s, i) => s.instruction === y[i]?.instruction && !!s.trigger === !!y[i]?.trigger);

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
 * A finding's verification by the engine as the API shows it (getFindingVerification): the stored state, the plan's
 * strategies and the report. A decided verification whose report control didn't keep (or can't read any more) is read
 * from the engine with `fetchReport`; when that fails too the view says so in `error` and has no report.
 */
export async function findingVerificationView(
  db: Db,
  findingId: string,
  fetchReport?: (planId: string) => Promise<VerifyReport>,
): Promise<FindingVerification> {
  const r = one<RowOf<'engine_verifications'>>(db, 'SELECT * FROM engine_verifications WHERE finding_id = ?', findingId);
  const base = { finding_id: findingId, plan_id: null, strategies: [], report: null, error: null };
  if (!r) return { ...base, state: 'none', updated_at: null };
  const state = FINDING_VERIFICATION_STATES.find((s) => s === r.state && s !== 'none') ?? 'failed';
  const plan = r.plan_json ? VerifyPlan.safeParse(JSON.parse(r.plan_json)) : null;
  const stored = r.report_json ? VerifyReport.safeParse(JSON.parse(r.report_json)) : null;
  let report = stored?.success ? stored.data : null;
  let error = r.error;
  if (!report && state === 'done' && r.plan_id && fetchReport) {
    try {
      report = await fetchReport(r.plan_id);
    } catch (e) {
      error = `the engine's report could not be read: ${errorMessage(e)}`;
    }
  }
  return {
    ...base,
    state,
    plan_id: r.plan_id,
    strategies: plan?.success ? plan.data.strategies : [],
    report,
    error,
    updated_at: r.updated_at,
  };
}
