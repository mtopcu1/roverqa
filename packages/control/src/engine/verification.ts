// Leads as sent: the check of a lead
//
// A check is asked for by lead id and nothing else. Its checker (the one of the run that produced the lead) answers
// with the plan to replay; control stores the plan as sent, queues one replay job that carries it, and when that
// job has ended asks for the verdict. The verdict and the judgement of every attempt are stored as sent, and the
// lead takes the status of the verdict one to one. Control judges nothing and builds no record of its own.
//
// A checker that cannot be reached makes the check wait, with the reason, for as long as it takes: nothing is given up
// and no other checker is asked in its place. A checker that answers "this lead cannot be checked" has answered: the
// check ends `could_not_check` with its reason and is not asked again. A lead with a held gate is never checked.
import {
  errorMessage,
  isTerminalJobStatus,
  type Job,
  type JobStatus,
  LeadId,
  type Verdict as SentVerdict,
  type Unknown,
  unknown,
  type VerifyPlanV2,
} from '@roverqa/shared';
import type { CheckerOf } from '../checker/checkers.js';
import type { CheckerHost } from '../checker/host.js';
import type { StoredLead as SentLead, StoredLeadCheck, StoredLeadPlan } from '../store/leads.js';
import { all, one } from '../store/rows.js';
import { conflict, notFound } from '../util/errors.js';
import { newId, ulid } from '../util/ids.js';
import { sentLeads } from './leads.js';
import { checkPersona, reasonText, STATUS_OF } from './verify-views.js';

export const LEAD_CHECKS_EVERY_MS = 5_000;

/** How the reason of a check that stopped on a held gate starts. */
const HELD = 'the lead is held';

export class LeadChecks {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly d: Pick<CheckerHost, 'checkers' | 'store' | 'db' | 'clock' | 'bus' | 'log'>) {}

  /**
   * A lead was read from its checker. One that passed the gate, is open and was never checked gets its check; a
   * held lead never does, whatever else is true of it.
   */
  onLead(lead: SentLead): void {
    if (lead.lead.gate.type !== 'passed' || lead.status !== 'open') return;
    // Checked before: only a check that stopped because the lead was held then is followed by a new one by itself.
    const last = this.d.store.leads.checksOf(lead.project_id, lead.lead_id).at(-1);
    if (last && !(last.state === 'stopped' && lead.status_reason?.startsWith(HELD))) return;
    this.open(lead);
  }

  /**
   * A person asks for the check of a lead. A lead that is being checked keeps its check. A held lead is refused
   * with the reason it is held for, and so is one that was set aside.
   */
  request(projectId: string, leadId: string): StoredLeadCheck {
    const lead = this.d.store.leads.get(projectId, leadId);
    if (!lead) throw notFound('lead', leadId);
    this.refusal(lead);
    return this.openCheckOf(lead) ?? this.open(lead);
  }

  /** Throws the refusal of a check nobody may ask for: the lead is held, or was set aside. */
  refusal(lead: SentLead): void {
    if (lead.lead.gate.type === 'held')
      throw conflict(`lead ${lead.lead_id} is held (${lead.lead.gate.reason}): it is not sent to verification`, {
        gate: lead.lead.gate,
      });
    if (lead.status === 'dismissed' || lead.status === 'closed')
      throw conflict(`lead ${lead.lead_id} is ${lead.status}: it is not checked`);
  }

  /** A person sets a lead aside: its open check stops, and a replay job that has not started is cancelled. */
  dismiss(projectId: string, leadId: string): SentLead {
    const { store } = this.d;
    if (!store.leads.get(projectId, leadId)) throw notFound('lead', leadId);
    const at = this.now();
    const cancelled: Job[] = [];
    const lead = this.d.db.transaction(() => {
      for (const check of store.leads.checksOf(projectId, leadId)) {
        if (check.state !== 'requested' && check.state !== 'running') continue;
        store.leads.stopCheck(check.id, at);
        cancelled.push(...this.cancelQueued(check, 'the lead was dismissed', at));
      }
      return store.leads.setStatus(projectId, leadId, 'dismissed', null, at);
    })();
    for (const job of cancelled) this.d.bus.publish(job.project_id, { type: 'job.updated', job });
    return lead;
  }

  /**
   * One step of every open check, after the leads that should have a check and have none got theirs (a lead stored
   * right before control stopped). Resolves when each check has taken its step.
   */
  async advance(): Promise<void> {
    const unchecked = all<{ project_id: string; lead_id: string }>(
      this.d.db,
      `SELECT project_id, lead_id FROM leads l WHERE gate = 'passed' AND status = 'open'
         AND NOT EXISTS (SELECT 1 FROM lead_checks c WHERE c.project_id = l.project_id AND c.lead_id = l.lead_id)
       ORDER BY received_at, lead_id`,
    );
    for (const u of unchecked) {
      const lead = this.d.store.leads.get(u.project_id, u.lead_id);
      if (lead) this.onLead(lead);
    }
    await Promise.all(this.d.store.leads.openChecks().map((check) => this.later(check.id)));
  }

  /** The plan a replay job carries, as its checker sent it; null for a job that replays none. */
  planOfJob(jobId: string): VerifyPlanV2 | null {
    return this.d.store.leads.planOfJob(jobId)?.plan ?? null;
  }

  private openCheckOf(lead: SentLead): StoredLeadCheck | null {
    const checks = this.d.store.leads.checksOf(lead.project_id, lead.lead_id);
    return checks.find((c) => c.state === 'requested' || c.state === 'running') ?? null;
  }

  private open(lead: SentLead): StoredLeadCheck {
    const { store } = this.d;
    const at = this.now();
    const check = this.d.db.transaction(() => {
      const opened = store.leads.openCheck(`chk_${ulid()}`, lead.project_id, lead.lead_id, at);
      store.leads.setStatus(lead.project_id, lead.lead_id, 'checking', null, at);
      return opened;
    })();
    void this.later(check.id);
    return check;
  }

  /**
   * One step of a check at a time: while a step runs (a checker that is slow to answer), a further pass waits for
   * that one and adds none. A step that throws is logged; the next pass tries again.
   */
  private later(checkId: string): Promise<void> {
    const running = this.chains.get(checkId);
    if (running) return running;
    const run = Promise.resolve()
      .then(() => this.step(checkId))
      .catch((e) => {
        this.d.log('error', 'a step of a lead check failed', { check_id: checkId, error: errorMessage(e) });
      });
    this.chains.set(checkId, run);
    void run.then(() => {
      if (this.chains.get(checkId) === run) this.chains.delete(checkId);
    });
    return run;
  }

  private async step(checkId: string): Promise<void> {
    const { store } = this.d;
    const check = this.openCheck(checkId);
    if (!check || this.stoppedAsHeld(check)) return;
    const of = this.d.checkers.forLead(check.project_id, check.lead_id);
    const plans = store.leads.plansOf(check.id);
    const last = plans.at(-1);
    if (!last) return this.planNext(check, of, plans);
    // A plan without a job: control stopped between storing the plan and queueing its replay.
    if (!last.job_id) return this.queue(check, last);
    const status = this.jobStatus(last.job_id);
    if (status !== null && !isTerminalJobStatus(status)) return;
    if (!last.job_end) store.leads.endPlanJob(last.job_id, this.now());
    return this.afterReplay(check, of, plans, last, status);
  }

  /** The replay job of the last plan has ended: the verdict is asked for, and what follows depends on the answer. */
  private async afterReplay(
    check: StoredLeadCheck,
    of: CheckerOf,
    plans: readonly StoredLeadPlan[],
    last: StoredLeadPlan,
    jobEnd: JobStatus | null,
  ): Promise<void> {
    const answer = await of.leads.verdict(check.project_id, last.plan_id);
    if (answer.known) return this.judge(check.id, answer.value);
    // A checker that could not be reached is asked again on the next pass, for as long as it takes.
    if (answer.reason === 'infra') return this.wait(check.id, answer);
    // The replay did not run to its end and the checker has no verdict from what it got: nothing more will come of
    // this check. It stops with the reason, the lead is open again, and a person can ask for another check.
    if (jobEnd !== 'completed') {
      // What the job did record may still be on its way: the checker is asked again once it has all of it.
      if (jobEnd && last.job_id && !this.delivered(last.job_id)) return this.wait(check.id, answer);
      const how = jobEnd ? `ended ${jobEnd}` : 'is gone';
      return this.stop(check, `the replay job ${how} and the checker has no verdict (${reasonText(answer)})`);
    }
    this.wait(check.id, answer);
    // No verdict yet from a checker that answered. Once it has every record of the replay it may want another plan
    // replayed first; until then it is still reading, and asking for a plan would start a replay nobody needs.
    if (last.job_id && this.delivered(last.job_id)) await this.planNext(check, of, plans);
  }

  /** Whether the checker has every record of a job. Only the records of engine jobs are sent anywhere. */
  private delivered(jobId: string): boolean {
    return this.d.store.records.streamsOfJob(jobId).every((s) => s.checker !== 'engine' || s.forwarded_no >= s.records - 1);
  }

  /** Asks the checker for the plan to replay next. A plan this check already has means: nothing new to replay. */
  private async planNext(check: StoredLeadCheck, of: CheckerOf, had: readonly StoredLeadPlan[]): Promise<void> {
    const { store } = this.d;
    // The gate is read right before the checker is asked and again after its answer: the lead may be sent again
    // while control waits.
    const before = this.openCheck(check.id);
    if (!before || this.stoppedAsHeld(before)) return;
    const planned = await of.leads.verify(check.project_id, check.lead_id);
    const now = this.openCheck(check.id);
    if (!now || this.stoppedAsHeld(now)) return;
    if (!planned.known) {
      // A checker that could not be reached is asked again on the next pass. With a replay behind it, the check waits
      // for its verdict, and that reason is the one kept.
      if (planned.reason === 'infra') {
        if (had.length === 0) this.wait(check.id, planned);
        return;
      }
      return this.cannotCheck(check, planned);
    }
    const plan = planned.value;
    if (had.some((p) => p.plan_id === plan.plan_id)) return;
    const other = store.leads.plan(check.project_id, plan.plan_id);
    const otherLead = other ? (store.leads.check(other.check_id)?.lead_id ?? null) : null;
    if (plan.lead_id !== check.lead_id || (other && otherLead !== check.lead_id)) {
      const why = plan.lead_id !== check.lead_id ? `a plan for the lead ${plan.lead_id}` : 'a plan of the check of another lead';
      this.d.log('error', 'the checker answered the check of a lead with a plan that is not its own: not replayed', {
        check_id: check.id,
        lead_id: check.lead_id,
        plan_id: plan.plan_id,
      });
      this.wait(check.id, unknown('not_applicable', `the checker answered with ${why}`));
      return;
    }
    if (other) {
      // The plan of an earlier check of this lead: the checker has nothing new to replay, so this check is answered
      // by the verdict of that plan, as sent, and the plan is not replayed again. With no verdict for it and its
      // replay over, nothing more can come: the check stops with the reason.
      const answer = await of.leads.verdict(check.project_id, plan.plan_id);
      if (answer.known) return this.judge(check.id, answer.value);
      // Its replay never ran to an end of its own (cancelled, or never queued): it is replayed now, for this check.
      const ran = other.job_id ? this.jobStatus(other.job_id) : null;
      if (ran === null || ran === 'cancelled') return this.queue(check, other);
      const over = !other.job_id || other.job_end !== null || isTerminalJobStatus(this.jobStatus(other.job_id) ?? 'failed');
      if (answer.reason === 'infra' || !over || (other.job_id && !this.delivered(other.job_id))) return this.wait(check.id, answer);
      const still = this.openCheck(check.id);
      if (still) this.stop(still, `the checker has no new plan and no verdict for the plan ${plan.plan_id} (${reasonText(answer)})`);
      return;
    }
    const stored = store.leads.addPlan(check.id, plan, this.now());
    this.queue(check, stored);
  }

  /**
   * The checker answered the plan request with "this lead cannot be checked" and why. That is its answer, not an
   * outage: the check is judged `could_not_check` with the reason as sent, once, and nobody asks the checker about
   * it again. The lead is open with the reason, and a person can ask for another check.
   */
  private cannotCheck(check: StoredLeadCheck, why: Unknown): void {
    this.d.log('info', 'the checker cannot check a lead: the check ends with could not check', {
      check_id: check.id,
      lead_id: check.lead_id,
      reason: reasonText(why),
    });
    // The id as stored is the checker's own, stored as sent: it is the one the verdict names.
    this.judge(check.id, { lead_id: LeadId.parse(check.lead_id), verdict: { type: 'could_not_check', reason: why }, attempts: [] });
  }

  /**
   * A lead that is held now is not checked: its open check stops, whatever it was waiting for. The same for a lead
   * that was closed or dismissed while its check ran (it came from an app instance that failed a check, or a person
   * dismissed it): nothing more is replayed for it, and it stays as it is.
   */
  private stoppedAsHeld(check: StoredLeadCheck): boolean {
    const lead = this.d.store.leads.get(check.project_id, check.lead_id);
    if (lead?.status === 'closed' || lead?.status === 'dismissed') {
      this.stop(check, `the lead is ${lead.status}${lead.status_reason ? ` (${lead.status_reason})` : ''}: it is not checked`);
      return true;
    }
    const gate = lead?.lead.gate;
    if (gate?.type !== 'held') return false;
    this.stop(check, `${HELD} (${gate.reason})`);
    return true;
  }

  /** Cancels the replay jobs of a check that no agent has taken yet. Inside a transaction; the caller publishes. */
  private cancelQueued(check: StoredLeadCheck, why: string, at: string): Job[] {
    const { store } = this.d;
    const cancelled: Job[] = [];
    for (const plan of store.leads.plansOf(check.id)) {
      if (!plan.job_id || plan.job_end || this.jobStatus(plan.job_id) !== 'queued') continue;
      const job: Job = { ...store.job(plan.job_id), status: 'cancelled', ended_at: at, outcome_summary: why };
      store.putJob(job);
      store.leads.endPlanJob(job.id, at);
      cancelled.push(job);
    }
    return cancelled;
  }

  /** Stops a check without a verdict. The lead is open again, with why; a replay nobody has taken is cancelled. */
  private stop(check: StoredLeadCheck, why: string): void {
    const { store } = this.d;
    const at = this.now();
    const cancelled = this.d.db.transaction(() => {
      store.leads.stopCheck(check.id, at);
      if (store.leads.get(check.project_id, check.lead_id)?.status === 'checking')
        store.leads.setStatus(check.project_id, check.lead_id, 'open', why, at);
      return this.cancelQueued(check, why, at);
    })();
    for (const job of cancelled) this.d.bus.publish(job.project_id, { type: 'job.updated', job });
    this.d.log('warn', 'a lead check stopped without a verdict', { check_id: check.id, lead_id: check.lead_id, reason: why });
  }

  /** One replay job for the plan: an ordinary queued repro job of no run and no finding, placed like any other. */
  private queue(check: StoredLeadCheck, plan: StoredLeadPlan): void {
    const { store } = this.d;
    const persona = checkPersona(this.d.store, this.d.db, check);
    if (!persona) {
      this.wait(check.id, unknown('not_applicable', 'the project has no persona to replay the plan as'));
      return;
    }
    const t = this.d.clock.now();
    const job: Job = {
      id: newId('job', t.getTime()),
      project_id: check.project_id,
      run_id: null,
      kind: 'repro',
      persona_id: persona,
      mode: null,
      finding_id: null,
      agent_id: null,
      status: 'queued',
      created_at: t.toISOString(),
      started_at: null,
      ended_at: null,
      outcome_summary: null,
    };
    this.d.db.transaction(() => {
      store.putJob(job);
      store.leads.setPlanJob(check.project_id, plan.plan_id, job.id);
    })();
    this.d.bus.publish(job.project_id, { type: 'job.updated', job });
  }

  /** Stores the verdict as sent; the lead takes its status one to one. */
  private judge(checkId: string, verdict: SentVerdict): void {
    const { store } = this.d;
    const check = this.openCheck(checkId);
    if (!check) return;
    if (verdict.lead_id !== check.lead_id) {
      this.d.log('error', 'the checker answered the check of a lead with the verdict of another lead: not stored', {
        check_id: check.id,
        lead_id: check.lead_id,
        verdict_lead_id: verdict.lead_id,
      });
      this.wait(check.id, unknown('not_applicable', `the checker answered with the verdict of the lead ${verdict.lead_id}`));
      return;
    }
    const at = this.now();
    const result = verdict.verdict;
    this.d.db.transaction(() => {
      store.leads.judge(check.id, verdict, at);
      // A lead a person set aside while it was checked stays set aside; its verdict is kept on the check.
      if (store.leads.get(check.project_id, check.lead_id)?.status !== 'checking') return;
      const reason = result.type === 'could_not_check' ? reasonText(result.reason) : null;
      store.leads.setStatus(check.project_id, check.lead_id, STATUS_OF[result.type], reason, at);
    })();
  }

  private wait(checkId: string, why: Unknown): void {
    const check = this.openCheck(checkId);
    if (!check || JSON.stringify(check.waiting) === JSON.stringify(why)) return;
    this.d.store.leads.setWaiting(checkId, why, this.now());
  }

  private openCheck(checkId: string): StoredLeadCheck | null {
    const check = this.d.store.leads.check(checkId);
    return check && (check.state === 'requested' || check.state === 'running') ? check : null;
  }

  private jobStatus(jobId: string): JobStatus | null {
    return one<{ status: JobStatus }>(this.d.db, 'SELECT status FROM jobs WHERE id = ?', jobId)?.status ?? null;
  }

  private now(): string {
    return this.d.clock.now().toISOString();
  }
}

const perControl = new WeakMap<object, LeadChecks>();

/** Control wires the module to the checker seam: leads that passed the gate are checked, and open checks move on. */
export function register(host: CheckerHost): void {
  const checks = new LeadChecks(host);
  perControl.set(host, checks);
  const sent = sentLeads(host);
  if (!sent) throw new Error('the lead checks are wired after the leads as sent (engine/leads.ts)');
  sent.listen((lead) => checks.onLead(lead));
  host.every('engine.lead_checks', LEAD_CHECKS_EVERY_MS, () => checks.advance());
}

/** The lead checks of the control this host belongs to; null before control wired the module. */
export function leadChecks(host: object): LeadChecks | null {
  return perControl.get(host) ?? null;
}
