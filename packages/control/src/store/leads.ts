// Leads, their checks and their verdicts, as the checker sent them (leads, lead_cursors, lead_checks, lead_plans).
// The lead, the plan and the verdict are kept whole; the columns beside them are copies of their fields for filters
// and grouping. Nothing here computes a key, compares screens or changes an id: leads are grouped by the `key` they
// came with.
import { type LeadV2, RunChecker, type Unknown, type Verdict, type VerifyPlanV2 } from '@roverqa/shared';
import { z } from 'zod';
import type { Db } from '../db/migrate.js';
import { notFound } from '../util/errors.js';
import { all, fromJson, json, one, type RowOf } from './rows.js';

/**
 * Where a lead is.
 * - `open`: not checked, or a check could not say (`status_reason` holds why).
 * - `checking`: a check is under way.
 * - `reproduced`, `not_reproduced`, `flaky`: the verdict of its last check, one to one.
 * - `dismissed`: a person set it aside.
 * - `closed`: closed without a check (`status_reason` says why).
 */
export const LEAD_STATUSES = ['open', 'checking', 'reproduced', 'not_reproduced', 'flaky', 'dismissed', 'closed'] as const;
const LeadStatus = z.enum(LEAD_STATUSES);
export type LeadStatus = z.infer<typeof LeadStatus>;

export interface StoredLead {
  project_id: string;
  lead_id: string;
  checker: RunChecker;
  /** Where the input that triggered it came from; null when control does not hold that input. */
  run_id: string | null;
  job_id: string | null;
  lead: LeadV2;
  status: LeadStatus;
  status_reason: string | null;
  finding_id: string | null;
  received_at: string;
  updated_at: string;
}

export const LEAD_CHECK_STATES = ['requested', 'running', 'judged', 'stopped'] as const;
const LeadCheckState = z.enum(LEAD_CHECK_STATES);
export type LeadCheckState = z.infer<typeof LeadCheckState>;

export interface StoredLeadCheck {
  id: string;
  project_id: string;
  lead_id: string;
  state: LeadCheckState;
  /** Why no plan is out yet, when the checker could not be asked. */
  waiting: Unknown | null;
  /** The verdict as sent, attempt judgements included; null until the check is judged. */
  verdict: Verdict | null;
  requested_at: string;
  updated_at: string;
}

export interface StoredLeadPlan {
  project_id: string;
  plan_id: string;
  check_id: string;
  plan: VerifyPlanV2;
  /** The replay job that runs the plan, and when it ended. */
  job_id: string | null;
  job_end: string | null;
  created_at: string;
}

type LeadRow = RowOf<'leads'>;
type CheckRow = RowOf<'lead_checks'>;
type PlanRow = RowOf<'lead_plans'>;

const leadFromRow = (r: LeadRow): StoredLead => ({
  project_id: r.project_id,
  lead_id: r.lead_id,
  checker: RunChecker.parse(r.checker),
  run_id: r.run_id,
  job_id: r.job_id,
  lead: fromJson<LeadV2>(r.lead_json),
  status: LeadStatus.parse(r.status),
  status_reason: r.status_reason,
  finding_id: r.finding_id,
  received_at: r.received_at,
  updated_at: r.updated_at,
});

const checkFromRow = (r: CheckRow): StoredLeadCheck => ({
  id: r.id,
  project_id: r.project_id,
  lead_id: r.lead_id,
  state: LeadCheckState.parse(r.state),
  waiting: r.waiting_json ? fromJson<Unknown>(r.waiting_json) : null,
  verdict: r.verdict_json ? fromJson<Verdict>(r.verdict_json) : null,
  requested_at: r.requested_at,
  updated_at: r.updated_at,
});

const planFromRow = (r: PlanRow): StoredLeadPlan => ({
  project_id: r.project_id,
  plan_id: r.plan_id,
  check_id: r.check_id,
  plan: fromJson<VerifyPlanV2>(r.plan_json),
  job_id: r.job_id,
  job_end: r.job_end,
  created_at: r.created_at,
});

export class LeadStore {
  constructor(private readonly db: Db) {}

  // -------------------------------------------------------------------------------------------------- leads

  /**
   * Stores a lead as sent. A lead control already has is written again as sent (a checker sends a lead again when it
   * has more sightings) and keeps its status, its finding and where it came from. Returns whether it was new.
   */
  put(lead: LeadV2, from: { project_id: string; checker: RunChecker; run_id: string | null; job_id: string | null }, at: string): boolean {
    const had = this.get(from.project_id, lead.id);
    this.db
      .prepare(
        `INSERT INTO leads (project_id, lead_id, checker, run_id, job_id, oracle, key, defect_class, screen_id, gate, gate_reason,
           lead_json, status, received_at, updated_at)
         VALUES (@project_id, @lead_id, @checker, @run_id, @job_id, @oracle, @key, @defect_class, @screen_id, @gate, @gate_reason,
           @lead_json, 'open', @at, @at)
         ON CONFLICT (project_id, lead_id) DO UPDATE SET oracle = excluded.oracle, key = excluded.key,
           defect_class = excluded.defect_class, screen_id = excluded.screen_id, gate = excluded.gate,
           gate_reason = excluded.gate_reason, lead_json = excluded.lead_json, updated_at = excluded.updated_at,
           run_id = COALESCE(leads.run_id, excluded.run_id), job_id = COALESCE(leads.job_id, excluded.job_id)`,
      )
      .run({
        project_id: from.project_id,
        lead_id: lead.id,
        checker: from.checker,
        run_id: from.run_id,
        job_id: from.job_id,
        oracle: lead.oracle,
        key: lead.key,
        defect_class: lead.defect_key.class,
        screen_id: lead.screen_id,
        gate: lead.gate.type,
        gate_reason: lead.gate.type === 'held' ? lead.gate.reason : null,
        lead_json: json(lead),
        at,
      });
    return had === null;
  }

  get(projectId: string, leadId: string): StoredLead | null {
    const r = one<LeadRow>(this.db, 'SELECT * FROM leads WHERE project_id = ? AND lead_id = ?', projectId, leadId);
    return r ? leadFromRow(r) : null;
  }

  /** The leads of a project, oldest first, with the given statuses (all when none is given). */
  list(projectId: string, statuses: readonly LeadStatus[] = []): StoredLead[] {
    return all<LeadRow>(
      this.db,
      `SELECT * FROM leads WHERE project_id = ? AND (? = '[]' OR status IN (SELECT value FROM json_each(?)))
       ORDER BY received_at, lead_id`,
      projectId,
      json(statuses),
      json(statuses),
    ).map(leadFromRow);
  }

  /** The leads of a project that came with this key, oldest first. */
  withKey(projectId: string, key: string): StoredLead[] {
    return all<LeadRow>(this.db, 'SELECT * FROM leads WHERE project_id = ? AND key = ? ORDER BY received_at, lead_id', projectId, key).map(
      leadFromRow,
    );
  }

  /** The leads a finding came from, oldest first. */
  ofFinding(findingId: string): StoredLead[] {
    return all<LeadRow>(this.db, 'SELECT * FROM leads WHERE finding_id = ? ORDER BY received_at, lead_id', findingId).map(leadFromRow);
  }

  setStatus(projectId: string, leadId: string, status: LeadStatus, reason: string | null, at: string): StoredLead {
    this.db
      .prepare('UPDATE leads SET status = ?, status_reason = ?, updated_at = ? WHERE project_id = ? AND lead_id = ?')
      .run(status, reason, at, projectId, leadId);
    return this.need(projectId, leadId);
  }

  /** The finding of the lead; null takes the lead out of its finding. */
  setFinding(projectId: string, leadId: string, findingId: string | null, at: string): StoredLead {
    this.db
      .prepare('UPDATE leads SET finding_id = ?, updated_at = ? WHERE project_id = ? AND lead_id = ?')
      .run(findingId, at, projectId, leadId);
    return this.need(projectId, leadId);
  }

  private need(projectId: string, leadId: string): StoredLead {
    const lead = this.get(projectId, leadId);
    if (!lead) throw notFound('lead', leadId);
    return lead;
  }

  // -------------------------------------------------------------------------------------------------- cursor

  /** The cursor of the last page of leads read from a checker; null: none read yet, start from the first. */
  cursor(projectId: string, checker: RunChecker): string | null {
    return (
      one<{ cursor: string | null }>(this.db, 'SELECT cursor FROM lead_cursors WHERE project_id = ? AND checker = ?', projectId, checker)
        ?.cursor ?? null
    );
  }

  setCursor(projectId: string, checker: RunChecker, cursor: string | null, at: string): void {
    this.db
      .prepare(
        `INSERT INTO lead_cursors (project_id, checker, cursor, polled_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, checker) DO UPDATE SET cursor = excluded.cursor, polled_at = excluded.polled_at`,
      )
      .run(projectId, checker, cursor, at);
  }

  // -------------------------------------------------------------------------------------------------- checks

  /** Opens a check of a lead: asked for, no plan yet. */
  openCheck(id: string, projectId: string, leadId: string, at: string): StoredLeadCheck {
    this.need(projectId, leadId);
    this.db
      .prepare("INSERT INTO lead_checks (id, project_id, lead_id, state, requested_at, updated_at) VALUES (?, ?, ?, 'requested', ?, ?)")
      .run(id, projectId, leadId, at, at);
    return this.needCheck(id);
  }

  check(id: string): StoredLeadCheck | null {
    const r = one<CheckRow>(this.db, 'SELECT * FROM lead_checks WHERE id = ?', id);
    return r ? checkFromRow(r) : null;
  }

  /** The checks of a lead, oldest first. */
  checksOf(projectId: string, leadId: string): StoredLeadCheck[] {
    return all<CheckRow>(
      this.db,
      'SELECT * FROM lead_checks WHERE project_id = ? AND lead_id = ? ORDER BY requested_at, id',
      projectId,
      leadId,
    ).map(checkFromRow);
  }

  /** The checks that are not judged and not stopped, oldest first. */
  openChecks(): StoredLeadCheck[] {
    return all<CheckRow>(this.db, "SELECT * FROM lead_checks WHERE state IN ('requested', 'running') ORDER BY requested_at, id").map(
      checkFromRow,
    );
  }

  /** Why a check has no plan yet (the checker could not be asked), or null once that is over. */
  setWaiting(id: string, why: Unknown | null, at: string): void {
    this.db.prepare('UPDATE lead_checks SET waiting_json = ?, updated_at = ? WHERE id = ?').run(why ? json(why) : null, at, id);
  }

  /** A plan for the check arrived: stored as sent, and the check runs. */
  addPlan(checkId: string, plan: VerifyPlanV2, at: string): StoredLeadPlan {
    const check = this.needCheck(checkId);
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO lead_plans (project_id, plan_id, check_id, strategy, plan_json, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (project_id, plan_id) DO NOTHING`,
        )
        .run(check.project_id, plan.plan_id, checkId, plan.strategy, json(plan), at);
      this.db
        .prepare("UPDATE lead_checks SET state = 'running', waiting_json = NULL, updated_at = ? WHERE id = ? AND state = 'requested'")
        .run(at, checkId);
    })();
    return this.needPlan(check.project_id, plan.plan_id);
  }

  plan(projectId: string, planId: string): StoredLeadPlan | null {
    const r = one<PlanRow>(this.db, 'SELECT * FROM lead_plans WHERE project_id = ? AND plan_id = ?', projectId, planId);
    return r ? planFromRow(r) : null;
  }

  /** The plans of a check, oldest first. */
  plansOf(checkId: string): StoredLeadPlan[] {
    return all<PlanRow>(this.db, 'SELECT * FROM lead_plans WHERE check_id = ? ORDER BY created_at, plan_id', checkId).map(planFromRow);
  }

  /** The plan a replay job runs; null for a job that runs none. */
  planOfJob(jobId: string): StoredLeadPlan | null {
    const r = one<PlanRow>(this.db, 'SELECT * FROM lead_plans WHERE job_id = ?', jobId);
    return r ? planFromRow(r) : null;
  }

  setPlanJob(projectId: string, planId: string, jobId: string): void {
    this.db.prepare('UPDATE lead_plans SET job_id = ?, job_end = NULL WHERE project_id = ? AND plan_id = ?').run(jobId, projectId, planId);
  }

  /** The replay job of a plan ended. */
  endPlanJob(jobId: string, at: string): void {
    this.db.prepare('UPDATE lead_plans SET job_end = COALESCE(job_end, ?) WHERE job_id = ?').run(at, jobId);
  }

  /** The verdict of a check, stored as sent. A check is judged once: a second verdict for it is refused. */
  judge(checkId: string, verdict: Verdict, at: string): StoredLeadCheck {
    const res = this.db
      .prepare(
        `UPDATE lead_checks SET state = 'judged', verdict = ?, verdict_json = ?, waiting_json = NULL, updated_at = ?
         WHERE id = ? AND state IN ('requested', 'running')`,
      )
      .run(verdict.verdict.type, json(verdict), at, checkId);
    const check = this.needCheck(checkId);
    if (res.changes === 0) throw new Error(`check ${checkId} is ${check.state}: it takes no verdict`);
    return check;
  }

  /** Stops a check that is not judged. */
  stopCheck(id: string, at: string): void {
    this.db
      .prepare(
        "UPDATE lead_checks SET state = 'stopped', waiting_json = NULL, updated_at = ? WHERE id = ? AND state IN ('requested', 'running')",
      )
      .run(at, id);
  }

  private needCheck(id: string): StoredLeadCheck {
    const check = this.check(id);
    if (!check) throw notFound('lead check', id);
    return check;
  }

  private needPlan(projectId: string, planId: string): StoredLeadPlan {
    const plan = this.plan(projectId, planId);
    if (!plan) throw notFound('plan', planId);
    return plan;
  }
}
