// Verification through the engine (engine/verification.ts): while an engine is enabled, a suspect is verified by the
// engine's plan. Control asks for the plan, queues one replay job per strategy round, sends the agents' attempts on,
// reports each round's end, and runs the next strategy or applies the report; the finding then moves and is filed as
// any other. An engine that can't be reached ends the verification at once with the cause; with the engine off, the
// layered verification runs as before.
import { type Job, leadKind, type VerifyAttempt, VerifyPlan, type VerifyReport, VerifyReport as VerifyReportSchema } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { leadFindingId, leadSuspect } from '../src/engine/leads.js';
import type { EngineVerification } from '../src/engine/verification.js';
import { seedFixtures } from '../src/seed.js';
import { one } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { engineFixture, FakeEngine, rulesetLead, sampleFact } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const engineConfig = { engine: { enabled: true, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } };
const PROJECT = 'prj_taskboard';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

async function setup(o: { enabled?: boolean } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  engine.planFor = (req, n) =>
    VerifyPlan.parse({
      ...engineFixture('verify-plan'),
      id: `plan-test${n}`,
      finding_id: req.suspect.finding_id,
      lead_id: req.suspect.lead?.id ?? null,
      oracle_layer: req.suspect.lead?.oracle.layer ?? 'intuition',
      target: req.target,
      limits: req.limits,
    });
  t = testControl({
    clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    config: o.enabled === false ? undefined : engineConfig,
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  const ctl = t.ctl;
  const verification = ctl.findingsFlow.engine as EngineVerification;
  return { engine, ctl, verification };
}

type Ctl = Awaited<ReturnType<typeof setup>>['ctl'];

/** A ruleset lead, raised by the engine and read by the leads poll: it becomes a suspect in verification. */
async function suspect(ctl: Ctl, engine: FakeEngine, id: string) {
  const lead = rulesetLead(id, 'afc_ver0000001');
  engine.raise(lead);
  expect(await ctl.engineLeads.poll()).toMatchObject({ suspects: 1 });
  return { lead, f: ctl.findings.get(leadFindingId(lead)) };
}

/** The same suspect, stored directly (no engine to read leads from). */
async function storedSuspect(ctl: Ctl, id: string) {
  const lead = rulesetLead(id, 'afc_ver0000001');
  const made = leadSuspect(
    lead,
    { job_id: ctl.store.session('ses_run1a1').job_id, session_id: 'ses_run1a1', step_id: 'stp_run1a1x006' },
    () => null,
  );
  if (!made.ok) throw new Error(made.reason);
  return { lead, f: await ctl.findings.storeSuspect(made.report) };
}

const reproJobs = (ctl: Ctl, findingId: string): Job[] =>
  ctl.db
    // By round: two rounds' jobs can share a created_at, and ids are random.
    .prepare(
      "SELECT j.id FROM jobs j LEFT JOIN engine_verify_jobs e ON e.job_id = j.id WHERE j.finding_id = ? AND j.kind = 'repro' ORDER BY e.strategy, j.created_at, j.id",
    )
    .all(findingId)
    .map((r) => ctl.store.job((r as { id: string }).id));

const engineJob = (ctl: Ctl, jobId: string) => !!ctl.db.prepare('SELECT 1 FROM engine_verify_jobs WHERE job_id = ?').get(jobId);

function attempt(plan: VerifyPlan, job: Job, strategy: number, index: number, outcome: 'reproduced' | 'not_reproduced'): VerifyAttempt {
  const base = (engineFixture('verify-report').attempts as VerifyAttempt[])[0]!;
  return {
    ...base,
    plan_id: plan.id,
    finding_id: plan.finding_id,
    job_id: job.id,
    strategy,
    strategy_kind: plan.strategies[strategy]!.kind,
    index,
    outcome,
    observed: {
      ...base.observed,
      conditions: base.observed.conditions.map((c) => ({ ...c, met: outcome === 'reproduced' })),
    },
  };
}

function endJob(ctl: Ctl, job: Job, status: 'completed' | 'failed' = 'completed') {
  const ended: Job = { ...ctl.store.job(job.id), status, ended_at: '2026-12-01T10:05:00.000Z' };
  ctl.store.putJob(ended);
  ctl.bus.publish(PROJECT, { type: 'job.updated', job: ended });
}

function report(plan: VerifyPlan, attempts: VerifyAttempt[]): VerifyReport {
  const r = engineFixture('verify-report') as VerifyReport;
  return VerifyReportSchema.parse({
    ...r,
    plan_id: plan.id,
    finding_id: plan.finding_id,
    attempts,
    winning_strategy: { index: 1, kind: plan.strategies[1]!.kind },
    round: { strategy: 1, kind: plan.strategies[1]!.kind, attempts_planned: 3, confirm_min: 2 },
  });
}

describe('verification through the engine', () => {
  it('plans a suspect, runs a replay job per strategy round and confirms it on the report', async () => {
    const { engine, ctl, verification } = await setup();
    ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    const { lead, f } = await suspect(ctl, engine, 'led_ver0001');
    expect(f.id).toBe(leadFindingId(lead));
    await vi.waitFor(() => expect(engine.plans.size).toBe(1));
    await verification.idle();

    // The plan request: the suspect as reported, with its lead, and the app to replay on.
    const stored = [...engine.plans.values()][0]!;
    expect(stored.req.suspect).toMatchObject({ finding_id: f.id, session_id: 'ses_run1a1', lead: { id: lead.id } });
    expect(leadKind(stored.req.suspect.lead!)).toBe('suspect');
    expect(stored.req.target).toMatchObject({ project_id: PROJECT, viewport: { width: expect.any(Number) } });
    const plan = stored.plan;

    // Round 1: one replay job for strategy 1, carrying the plan; an older agent replays its path and the trigger.
    const [job1] = reproJobs(ctl, f.id);
    expect(job1).toMatchObject({ status: 'queued', finding_id: f.id });
    const a1 = ctl.findingsFlow.jobAssignment(job1!);
    expect(a1.verify).toMatchObject({ plan: { id: plan.id }, strategy: 0 });
    expect(a1.repro?.path).toHaveLength(plan.strategies[0]!.path.length + plan.trigger.steps.length);
    expect(a1.repro?.setup).toEqual(plan.setup);
    expect(a1.repro_analysis).toBeNull();
    expect(ctl.findingsFlow.isLayerJob(job1!.id)).toBe(true);

    // Its attempt arrives (kept for the engine, stored on the finding); the job ends; the engine names strategy 2.
    engine.nextFor = (_id, round) =>
      round.strategy === 0 ? { next: 'run_strategy', strategy: 1 } : { next: 'done', report: report(plan, second) };
    const first = attempt(plan, job1!, 0, 0, 'not_reproduced');
    await ctl.findingsFlow.onVerifyAttempt(first);
    endJob(ctl, job1!);
    await vi.waitFor(() => expect(reproJobs(ctl, f.id)).toHaveLength(2));
    await verification.idle();
    expect(stored.attempts.map((a) => [a.job_id, a.index])).toEqual([[job1!.id, 0]]);
    expect(stored.rounds).toMatchObject([{ strategy: 0, job_id: job1!.id, job_end: 'completed' }]);

    // Round 2 reproduces three times out of three: the report confirms the finding.
    const job2 = reproJobs(ctl, f.id)[1]!;
    expect(ctl.findingsFlow.jobAssignment(job2).verify?.strategy).toBe(1);
    const second = [0, 1, 2].map((i) => attempt(plan, job2, 1, i, 'reproduced'));
    for (const a of second) await ctl.findingsFlow.onVerifyAttempt(a);
    endJob(ctl, job2);
    await vi.waitFor(() => expect(ctl.findings.get(f.id).status).toBe('confirmed'));
    await verification.idle();
    expect(stored.attempts).toHaveLength(4);
    expect(stored.rounds.map((r) => r.strategy)).toEqual([0, 1]);

    const done = ctl.findings.get(f.id);
    expect(done.history.map((h) => h.note).join('\n')).toContain('engine, strategy 2 (shortest_visible_path): 3/3 attempts reproduced');
    // Every attempt is on the finding; a change-type symptom is judged on the trigger's own before/after frames.
    expect(done.symptom_kind).toBe('change');
    expect(done.repro_attempts).toHaveLength(4);
    const shown = done.repro_attempts.find((a) => a.job_id === job2.id)!;
    expect(shown.vision_check).toMatchObject({
      answer: 'yes',
      kind: 'change',
      image: { sha256: second[0]!.evidence.after!.sha256 },
      before_image: { sha256: second[0]!.evidence.before!.sha256 },
    });
    // The views read the engine's report: the deciding round, and the shortest steps that reproduce.
    const view = ctl.findingsFlow.engine.report(done);
    expect(view.attempts.map((a) => a.job_id)).toEqual([job2.id, job2.id, job2.id]);
    expect(view.reproduced).toBe(3);
    expect(view.short).toBe(true);
    expect(view.path.map((s) => s.instruction)).toEqual(report(plan, second).shortest_steps.map((s) => s.instruction));

    // Confirmation left it alone (the report has the shortest steps); a user's minimise runs the analysis, as for any
    // finding, with an analysis job of its own.
    expect(done.repro_analysis ?? null).toBeNull();
    const asked = await ctl.findingsFlow.analyzeRepro(done);
    expect(asked.repro_analysis).toMatchObject({ status: expect.any(String) });
    expect(asked.repro_analysis?.full_path.length).toBeGreaterThan(0);
    const analysis = reproJobs(ctl, f.id).filter((j) => !engineJob(ctl, j.id));
    expect(analysis.length).toBeGreaterThan(0);
    expect(ctl.findingsFlow.jobAssignment(analysis[0]!).verify ?? null).toBeNull();
  });

  it('getFindingVerification shows the stored plan and report, and reads a missing report from the engine', async () => {
    const { engine, ctl, verification } = await setup();
    ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    const { f } = await suspect(ctl, engine, 'led_ver0002');
    await vi.waitFor(() => expect(engine.plans.size).toBe(1));
    await verification.idle();
    const plan = [...engine.plans.values()][0]!.plan;
    const get = async (id: string) => (await t!.call('GET', `/api/v1/findings/${id}/verification`)).body;

    // Running: the plan's strategies in order, no report yet.
    expect(await get(f.id)).toMatchObject({ state: 'running', plan_id: plan.id, report: null, error: null });
    expect((await get(f.id)).strategies.map((s: { kind: string }) => s.kind)).toEqual(plan.strategies.map((s) => s.kind));

    // Decided: the engine's report as stored.
    const [job] = reproJobs(ctl, f.id);
    const round = [0, 1, 2].map((i) => attempt(plan, job!, 0, i, 'reproduced'));
    engine.nextFor = () => ({
      next: 'done',
      report: report(
        plan,
        round.map((a) => ({ ...a, strategy: 1, strategy_kind: plan.strategies[1]!.kind })),
      ),
    });
    for (const a of round) await ctl.findingsFlow.onVerifyAttempt(a);
    endJob(ctl, job!);
    await vi.waitFor(() => expect(ctl.findings.get(f.id).status).toBe('confirmed'));
    await verification.idle();
    const done = await get(f.id);
    expect(done).toMatchObject({ state: 'done', report: { verdict: 'reproduced', plan_id: plan.id } });

    // Control lost its copy: the report is read from the engine; an engine that can't answer leaves the reason.
    ctl.db.prepare('UPDATE engine_verifications SET report_json = NULL WHERE finding_id = ?').run(f.id);
    expect((await get(f.id)).report).toEqual(done.report);
    engine.reports.clear();
    const lost = await get(f.id);
    expect(lost.report).toBeNull();
    expect(lost.error).toMatch(/the engine's report could not be read/);

    // A finding the engine never verified, and one that doesn't exist.
    const other = ctl.db.prepare('SELECT id FROM findings WHERE id != ? LIMIT 1').get(f.id) as { id: string };
    expect(await get(other.id)).toMatchObject({ state: 'none', plan_id: null, strategies: [], report: null });
    expect((await t!.call('GET', '/api/v1/findings/fnd_missing/verification')).status).toBe(404);
  });

  it('an engine that can not be reached ends the verification at once, inconclusive with the cause', async () => {
    const { engine, ctl, verification } = await setup();
    ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    engine.failOn = /^\/plans$/;
    engine.failures = ['network', 'network', 'network'];
    const { f } = await suspect(ctl, engine, 'led_ver0002');
    await vi.waitFor(() => expect(ctl.findings.get(f.id).status).toBe('inconclusive'));
    await verification.idle();
    const after = ctl.findings.get(f.id);
    expect(after.inconclusive_reason).toMatch(/^the engine could not plan the verification: .*fetch failed/);
    expect(reproJobs(ctl, f.id)).toEqual([]);
    expect(one(ctl.db, 'SELECT state FROM engine_verifications WHERE finding_id = ?', f.id)).toEqual({ state: 'failed' });
  });

  it('a round the engine can not judge ends the verification, and its next job is never queued', async () => {
    const { engine, ctl, verification } = await setup();
    ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    const { f } = await suspect(ctl, engine, 'led_ver0003');
    await vi.waitFor(() => expect(reproJobs(ctl, f.id)).toHaveLength(1));
    await verification.idle();
    // nextFor is not scripted: the engine answers 409.
    endJob(ctl, reproJobs(ctl, f.id)[0]!, 'failed');
    await vi.waitFor(() => expect(ctl.findings.get(f.id).status).toBe('inconclusive'));
    expect(ctl.findings.get(f.id).inconclusive_reason).toMatch(/could not judge the round of strategy 1: .*conflict/);
    expect(reproJobs(ctl, f.id)).toHaveLength(1);
    expect(engine.paths().filter((p) => p.endsWith('/rounds'))).toHaveLength(1);
  });

  it('a user who rejects the finding stops it: the queued replay job is cancelled', async () => {
    const { engine, ctl, verification } = await setup();
    ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    const { f } = await suspect(ctl, engine, 'led_ver0004');
    await vi.waitFor(() => expect(reproJobs(ctl, f.id)).toHaveLength(1));
    await verification.idle();
    ctl.findings.transition(f.id, 'rejected', 'user', null);
    await ctl.findingsFlow.onDismissed(ctl.findings.get(f.id));
    expect(reproJobs(ctl, f.id)[0]!.status).toBe('cancelled');
    expect(one(ctl.db, 'SELECT state FROM engine_verifications WHERE finding_id = ?', f.id)).toEqual({ state: 'stopped' });
  });

  it('with the engine off, the layered verification runs and the engine is never asked', async () => {
    const { engine, ctl } = await setup({ enabled: false });
    const { f } = await storedSuspect(ctl, 'led_ver0005');
    await vi.waitFor(() => expect(reproJobs(ctl, f.id).length).toBeGreaterThan(0));
    const [job] = reproJobs(ctl, f.id);
    expect(ctl.findingsFlow.engine.owns(job!.id)).toEqual({ kind: 'replay' });
    expect(ctl.findingsFlow.jobAssignment(job!).verify).toBeUndefined();
    expect(one(ctl.db, 'SELECT 1 AS x FROM engine_verifications WHERE finding_id = ?', f.id)).toBeUndefined();
    expect(engine.requests).toEqual([]);
  });

  it('the plan sets the deadline: control leaves it to an engine with plan_deadline, and gives an older one 2 hours', async () => {
    const { engine, ctl, verification } = await setup();
    await ctl.engine.hello();
    ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    await suspect(ctl, engine, 'led_ver0005');
    await vi.waitFor(() => expect(engine.plans.size).toBe(1));
    await verification.idle();
    const [first] = [...engine.plans.values()];
    expect(first!.req.limits.deadline_at).toBeUndefined();
    expect(Date.parse(first!.plan.limits.deadline_at)).toBeGreaterThan(Date.now());

    t?.close();
    const older = await setup();
    older.engine.capabilities = ['action_facts', 'leads', 'verify_plans', 'verify_reports'];
    await older.ctl.engine.hello();
    older.ctl.engineFacts.take(sampleFact({ id: 'afc_ver0000001' }));
    await suspect(older.ctl, older.engine, 'led_ver0006');
    await vi.waitFor(() => expect(older.engine.plans.size).toBe(1));
    await older.verification.idle();
    expect([...older.engine.plans.values()][0]!.req.limits.deadline_at).toBe('2026-12-01T12:00:00.000Z');
  });
});
