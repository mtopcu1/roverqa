// A discovery and a verification, end to end on contract version 2, once per checker. The class covered:
// what an agent records in a discovery job becomes a lead in the one inbox, the check of that lead reaches an agent as
// a replay job that carries the plan, and the verdict the checker gives from the replay is stored on the check as given.
//
// The agent side is the real agent protocol over a WebSocket and the engine side is the recorded engine over HTTP
// (scenario.ts). The scenario is the same for both checkers; the table below holds what differs: how each checker
// comes to its lead, its plans and its verdict.
import { SentLeads, type Verdict, type VerifyPlanV2 } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CHECKERS, type Checker, closeAll, discoveryAndCheck, inbox, inboxItem, PROJECT, protocolErrors } from './scenario.js';

afterEach(closeAll);

type Done = Awaited<ReturnType<typeof discoveryAndCheck>>;

/** What the checker itself says, asked through the seam of control: the plans it gave and the verdict of the first. */
interface Said {
  /** How many times the plan of the lead was replayed. */
  replays: number;
  /** The plans the checker gave, in the order it gave them. */
  plans: (d: Done) => VerifyPlanV2[];
  /** The verdict type the scenario must end with. */
  verdict: Verdict['verdict']['type'];
}

const SAID: Record<Checker, Said> = {
  // The engine has one plan per lead and is sent every record; it judged the one attempt it was sent.
  engine: {
    replays: 1,
    plans: (d) => [d.w.engine.plans.get(d.leadId)].flatMap((p) => (p ? [p] : [])),
    verdict: 'reproduced',
  },
  // The built-in checker replays the recorded inputs, and wants three attempts before it says anything.
  builtin: {
    replays: 3,
    plans: (d) => d.replays.map((r) => r.plan),
    verdict: 'reproduced',
  },
};

describe.each(CHECKERS)('a discovery and a verification end to end, checked by the %s checker', (checker) => {
  it('class: what an agent records in discovery reaches the one inbox as a lead, the lead that passed its gate is checked and the other is not', async () => {
    const d = await discoveryAndCheck(checker);
    const { w } = d;
    expect(w.ctl.store.run(w.run.id).checker).toBe(checker);
    // The discovery job came as job.assign, ran one session, and control holds its records as sent.
    expect(d.discovery.job).toMatchObject({ kind: 'discovery', run_id: w.run.id });
    expect(d.discovery.plan).toBeUndefined();
    const stored = w.ctl.store.records.recordsOfJob(d.discovery.job.id).map((r) => r.record);
    expect(stored).toEqual(d.seen.records);
    const sessions = await w.api('GET', `/api/v1/jobs/${d.discovery.job.id}/sessions`);
    expect(sessions.body.map((s: { id: string }) => s.id)).toEqual([d.session.id]);
    // The engine got the records in the order of the stream; a built-in run sends it nothing.
    const sentOn = w.engine.records.filter((r) => r.job_id === d.discovery.job.id).map((r) => r.record);
    expect(sentOn).toEqual(checker === 'engine' ? d.seen.records : []);

    // Both reports are leads in the one inbox, under the checker of the run, with the job they came from.
    expect(
      inbox(w)
        .map((l) => l.lead_id)
        .sort(),
    ).toEqual([d.leadId, d.heldId].sort());
    const item = inboxItem(w, d.leadId);
    expect(item).toMatchObject({ checker, run_id: w.run.id, job_id: d.discovery.job.id, gate: { held: false } });
    expect(item.lead).toMatchObject({
      oracle: 'claim',
      report_id: d.seen.claimed.id,
      trigger: { seen_at_input_id: d.seen.claimed.at_input },
    });
    // The lead without a measurement is held: shown with its reason, never checked.
    expect(inboxItem(w, d.heldId)).toMatchObject({ status: 'open', gate: { held: true, reason: 'evidence_missing' }, checks: [] });
    expect(w.leads.checksOf(PROJECT, d.heldId)).toEqual([]);
    expect(protocolErrors(w)).toEqual([]);
  });

  it('class: the check of a lead reaches an agent as a replay job that carries the plan of the checker, as the checker gave it', async () => {
    const d = await discoveryAndCheck(checker);
    const { w } = d;
    const said = SAID[checker];
    expect(d.replays).toHaveLength(said.replays);
    const [check, ...others] = w.leads.checksOf(PROJECT, d.leadId);
    expect(others).toEqual([]);
    if (!check) throw new Error('the lead has no check');
    // The plans control stored for the check are the plans the checker gave, and each reached the agent unchanged.
    const plans = w.leads.plansOf(check.id);
    expect(plans.map((p) => p.plan)).toEqual(said.plans(d));
    expect(d.replays.map((r) => r.assign.plan)).toEqual(plans.map((p) => p.plan));
    expect(plans.every((p) => p.plan.lead_id === d.leadId)).toBe(true);
    // One replay job per plan: a job of no run, placed like any other, that ran the plan once.
    expect(d.replays.map((r) => r.assign.job.id)).toEqual(plans.map((p) => p.job_id));
    for (const r of d.replays) {
      expect(r.assign.job).toMatchObject({ kind: 'repro', run_id: null, finding_id: null });
      expect(w.ctl.store.job(r.assign.job.id)).toMatchObject({ status: 'completed', outcome: { type: 'completed' } });
      // The records of the attempt are stored as sent: the inputs of the plan's steps, then the attempt end.
      expect(w.ctl.store.records.recordsOfJob(r.assign.job.id).map((x) => x.record)).toEqual(r.attempt.records);
      expect(r.attempt.records.at(-1)).toMatchObject({ type: 'attempt_end', attempt_end: { plan_id: r.plan.plan_id } });
      expect(r.attempt.inputs).toHaveLength(r.plan.steps.length);
    }
    if (checker === 'engine') {
      // The check was asked for by the id of the lead, once, and the engine was sent the attempt.
      const verify = `POST /leads/${encodeURIComponent(d.leadId)}/verify`;
      expect(w.engine.calls.filter((call) => call.startsWith('POST /leads/'))).toEqual([verify]);
      const attempt = w.engine.records.filter((r) => r.job_id === d.replays[0]?.assign.job.id);
      expect(attempt.map((r) => r.record)).toEqual(d.replays[0]?.attempt.records);
      expect(attempt.every((r) => r.project_id === PROJECT && r.run_id === undefined)).toBe(true);
    } else {
      // The built-in checker replays what the agent recorded up to the report, and asks the question of the claim.
      expect(plans.map((p) => p.plan.plan_id)).toEqual([0, 1, 2].map((k) => `${d.leadId}:r0:recorded:a${k}`));
      expect(plans[0]?.plan.steps.map((s) => s.target.said)).toEqual(['control 0', 'control 1', 'control 2']);
      expect(w.engine.calls).toEqual([]);
    }
  });

  it('class: the verdict is stored on the check of the lead exactly as the checker gave it, and the lead takes its status', async () => {
    const d = await discoveryAndCheck(checker);
    const { w } = d;
    const said = SAID[checker];
    const first = said.plans(d)[0];
    if (!first) throw new Error('the checker gave no plan');
    // Asked now, through the seam, the checker gives its verdict for the plan: the one control stored.
    const answer = await w.ctl.checkers.forLead(PROJECT, d.leadId).leads.verdict(PROJECT, first.plan_id);
    if (!answer.known) throw new Error(`the checker has no verdict (${answer.reason})`);
    const given = answer.value;
    expect(given.lead_id).toBe(d.leadId);
    expect(given.verdict.type).toBe(said.verdict);
    // Every attempt the agent sent is in it, judged.
    expect(given.attempts.map((a) => a.attempt_id)).toEqual(d.replays.map((r) => r.attempt.end.attempt_id));
    expect(given.attempts.map((a) => a.judgement.result)).toEqual(d.replays.map(() => 'violated'));
    if (checker === 'engine') expect(w.engine.verdicts.get(first.plan_id)).toMatchObject({ known: true, value: given });

    const [check] = w.leads.checksOf(PROJECT, d.leadId);
    expect(check).toMatchObject({ state: 'judged', waiting: null });
    expect(check?.verdict).toEqual(given);
    expect(inboxItem(w, d.leadId)).toMatchObject({ status: said.verdict, status_reason: null });
    expect(inboxItem(w, d.leadId).checks[0]?.verdict).toEqual(given);
    // The same over the HTTP API, as the dashboard reads it.
    const res = await w.api('GET', `/api/v1/projects/${PROJECT}/leads/sent`);
    expect(res.status).toBe(200);
    const shown = SentLeads.parse(res.body).leads.find((l) => l.lead_id === d.leadId);
    expect(shown).toMatchObject({ checker, status: said.verdict, verdict: given.verdict, gate: { held: false } });
    // Judged once: a further pass asks for no plan, queues no job and changes nothing.
    const jobs = () => w.ctl.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get();
    const before = jobs();
    for (let i = 0; i < 3; i++) await w.checks.advance();
    expect(jobs()).toEqual(before);
    expect(w.leads.checksOf(PROJECT, d.leadId)).toHaveLength(1);
    expect(protocolErrors(w)).toEqual([]);
  });
});
