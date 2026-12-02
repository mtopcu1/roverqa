// End to end: control with an engine enabled, against a fake engine served over HTTP on 127.0.0.1 (real fetch, real
// sockets), an agent over its WebSocket and a fake GitHub. The agent reports action facts; they reach the engine in
// order. The engine raises a ruleset lead and an app_vs_itself warning: the lead is verified by the engine's plan (the
// agent replays it and sends its attempts) and filed as an issue; the warning is listed, never verified until someone
// files it from the list. The map views read the engine's map. An engine on another contract version is refused with a
// clear error.
import { MapSnapshot, ObservationView, ScreenDetail, type VerifyAttempt, VerifyPlan, VerifyReport, WarningList } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { leadFindingId } from '../src/engine/leads.js';
import type { EngineVerification } from '../src/engine/verification.js';
import { seedFixtures } from '../src/seed.js';
import { all } from '../src/store/rows.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { engineFixture, FakeEngine, rulesetLead, sampleFact, sampleLead } from './helpers/fake-engine.js';
import { GitHubMock } from './helpers/github-mock.js';

const PROJECT = 'prj_taskboard';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** The engine plans every suspect with its sample plan, for the suspect's own finding, lead and target. */
function planning(engine: FakeEngine): void {
  engine.planFor = (req, n) =>
    VerifyPlan.parse({
      ...engineFixture('verify-plan'),
      id: `plan-e2e${n}`,
      finding_id: req.suspect.finding_id,
      lead_id: req.suspect.lead?.id ?? null,
      oracle_layer: req.suspect.lead?.oracle.layer ?? 'intuition',
      target: req.target,
      limits: req.limits,
    });
}

async function start(engine: FakeEngine, gh = new GitHubMock()) {
  const served = await engine.listen();
  cleanups.push(served.close);
  const srv = await serverControl({
    config: { engine: { enabled: true, url: served.url, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } },
    env: { ROVERQA_ENGINE_TOKEN: engine.token, GITHUB_TOKEN: 'test-token' },
    githubFetch: gh.fetch,
  });
  cleanups.push(srv.cleanup);
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${srv.url}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer: unknown = await res.json();
    return { status: res.status, body: answer };
  };
  return { srv, ctl: srv.control, gh, api };
}

/** Confirmed findings of the project are filed on the fake GitHub, automatically. */
function autoFile(ctl: Awaited<ReturnType<typeof start>>['ctl']): void {
  const p = ctl.store.project(PROJECT);
  ctl.store.putProject({
    ...p,
    github: { repo: 'acme/app', evidence_branch: 'rover-evidence', labels: ['rover'], token_ref: 'env:GITHUB_TOKEN', auto_file: true },
  });
}

const JobAssign = z.object({
  payload: z.object({
    job: z.object({ id: z.string(), kind: z.string() }),
    verify: z.object({ plan: z.object({ id: z.string(), finding_id: z.string() }), strategy: z.number() }).nullish(),
  }),
});

/** An agent connected to control, with the job of a new discovery run accepted. */
async function agentWithJob(s: Awaited<ReturnType<typeof start>>) {
  const res = await s.api('POST', `/projects/${PROJECT}/runs`, {
    fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
  });
  expect(res.status).toBe(201);
  const agent = new FakeAgent({ url: s.srv.url, token: s.srv.agentToken, name: 'e2e' });
  await agent.connect();
  cleanups.push(() => agent.close());
  const assign = JobAssign.parse(await agent.waitFor((m) => m.type === 'job.assign', { includePast: true }));
  await agent.acked(agent.durable('job.accepted', { job_id: assign.payload.job.id }));
  await agent.acked(agent.durable('job.status', { job_id: assign.payload.job.id, status: 'running', detail: null }));
  return { id: assign.payload.job.id, agent };
}

describe('engine end to end (fake engine over HTTP)', () => {
  it('facts arrive in order; a ruleset lead is verified by the engine’s plan and filed; a warning is listed, then filed from the list', async () => {
    const engine = new FakeEngine();
    planning(engine);
    const s = await start(engine);
    const { ctl, gh } = s;
    const verification = ctl.findingsFlow.engine as EngineVerification;

    // An agent takes a job, then reports the acts of two sessions, interleaved.
    const job = await agentWithJob(s);
    const facts = [
      sampleFact({ id: 'afc_e2e0000001', job_id: job.id, seq: 1 }),
      sampleFact({ id: 'afc_e2e0000101', job_id: job.id, session_id: 'ses_run1a2', seq: 1, step_id: null }),
      sampleFact({ id: 'afc_e2e0000002', job_id: job.id, seq: 2 }),
      sampleFact({ id: 'afc_e2e0000102', job_id: job.id, session_id: 'ses_run1a2', seq: 2, step_id: null }),
      sampleFact({ id: 'afc_e2e0000003', job_id: job.id, seq: 3, step_id: 'stp_run1a1x007' }),
    ];
    const agent = job.agent;
    // The sessions and steps the facts are about (the fixture project's recorded run).
    await seedFixtures(ctl, fixtures());
    autoFile(ctl);
    // The seeded run's last jobs are still stopping (on its app and vision slots): they end, so the replay can start.
    for (const j of ['job_run3a', 'job_run3b'])
      ctl.store.putJob({ ...ctl.store.job(j), status: 'cancelled', ended_at: new Date().toISOString() });
    for (const fact of facts) await agent.acked(agent.durable('action.fact', { fact }));
    expect(await ctl.engineFacts.flush()).toMatchObject({ waiting: 0, stopped: null });
    // Each session's facts reach the engine in seq order (the background flush may send between frames).
    const got = [...engine.facts.values()];
    expect(got).toHaveLength(facts.length);
    for (const session of ['ses_run1a1', 'ses_run1a2'])
      expect(got.filter((f) => f.session_id === session).map((f) => f.seq)).toEqual(session === 'ses_run1a1' ? [1, 2, 3] : [1, 2]);
    // Every call after hello carried the agreed contract version and the token.
    expect(engine.requests.every((r) => r.headers.authorization === `Bearer ${engine.token}`)).toBe(true);
    // The discovery job ends; the agent is free for the replay.
    await agent.acked(agent.durable('job.status', { job_id: job.id, status: 'completed', detail: 'done' }));

    // The engine raises a ruleset lead and a warning; the leads poll reads both.
    const lead = rulesetLead('led_e2e_rule1', 'afc_e2e0000003');
    const warning = sampleLead({ id: 'led_e2e_warn1', fact_id: 'afc_e2e0000002' });
    engine.raise(lead);
    engine.raise(warning);
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 2, suspects: 1, warnings: 1, unmapped: 0, stopped: null });
    const findingId = leadFindingId(lead);
    expect(ctl.findings.get(findingId)).toMatchObject({
      reported_session_id: 'ses_run1a1',
      reported_step_id: 'stp_run1a1x007',
      gate: { passed: true, facts: ['afc_e2e0000003'] },
    });

    // The suspect is planned by the engine, with its lead; the warning is not.
    await vi.waitFor(() => expect(engine.plans.size).toBe(1));
    await verification.idle();
    const [stored] = [...engine.plans.values()];
    expect(stored!.req.suspect).toMatchObject({ finding_id: findingId, lead: { id: lead.id } });
    const plan = stored!.plan;

    // The agent gets the replay job with the plan's first strategy, replays it three times and reports each attempt
    // (the frames as blob refs), then ends the job; the engine's report confirms it.
    const assigned = JobAssign.parse(
      await agent.waitFor((m) => m.type === 'job.assign' && JobAssign.safeParse(m).data?.payload.job.kind === 'repro', {
        includePast: true,
      }),
    ).payload;
    expect(assigned.verify).toMatchObject({ plan: { id: plan.id, finding_id: findingId }, strategy: 0 });
    const replay = assigned.job.id;
    await agent.acked(agent.durable('job.accepted', { job_id: replay }));
    await agent.acked(agent.durable('job.status', { job_id: replay, status: 'running', detail: null }));
    const steps = fixtures().steps.filter((x) => x.session_id === 'ses_run1a1');
    const sample = VerifyReport.parse(engineFixture('verify-report')).attempts[0]!;
    const attempts: VerifyAttempt[] = [0, 1, 2].map((index) => ({
      ...sample,
      plan_id: plan.id,
      finding_id: findingId,
      job_id: replay,
      strategy: 0,
      strategy_kind: plan.strategies[0]!.kind,
      index,
      outcome: 'reproduced',
      evidence: { before: steps[5]!.screenshot_after, after: steps[6]!.screenshot_after, frames: [] },
      observed: { ...sample.observed, conditions: sample.observed.conditions.map((c) => ({ ...c, met: true })) },
    }));
    const r = engineFixture('verify-report');
    const report = VerifyReport.parse({
      ...r,
      plan_id: plan.id,
      finding_id: findingId,
      attempts,
      winning_strategy: { index: 0, kind: plan.strategies[0]!.kind },
      round: { strategy: 0, kind: plan.strategies[0]!.kind, attempts_planned: 3, confirm_min: 2 },
    });
    engine.nextFor = () => ({ next: 'done', report });
    for (const attempt of attempts) await agent.acked(agent.durable('verify.attempt', { attempt }));
    await agent.acked(agent.durable('job.status', { job_id: replay, status: 'completed', detail: 'done' }));

    // The engine has every attempt and the round's end; the finding is confirmed and filed through the filing path.
    await vi.waitFor(() => expect(ctl.findings.get(findingId).status).toBe('filed'), { timeout: 10_000 });
    await verification.idle();
    expect(stored!.attempts.map((a) => a.index)).toEqual([0, 1, 2]);
    expect(stored!.rounds).toMatchObject([{ strategy: 0, job_id: replay, job_end: 'completed' }]);
    const filed = ctl.findings.get(findingId);
    expect(filed.history.map((h) => h.to)).toEqual(expect.arrayContaining(['repro_queued', 'confirmed', 'filed']));
    expect(filed.repro_attempts.filter((a) => a.job_id === replay)).toHaveLength(3);
    expect(gh.issues).toHaveLength(1);
    const issue = gh.issues[0]!;
    expect(filed.issue).toMatchObject({ repo: 'acme/app', number: issue.number });
    // The issue's steps are the engine's shortest steps, credentials masked.
    const stepLines = issue.body.split('### Steps to reproduce\n')[1]!.trim().split('\n\n')[0]!.split('\n');
    expect(stepLines).toEqual(
      report.shortest_steps.map((st, i) => `${i + 1}. ${st.instruction.replace(/\{\{cred:[^}]+\}\}/g, '`‹secret›`')}`),
    );
    expect(issue.body).toContain('3 / 3');

    // The warning is listed under Unusual behaviour, with no finding and no plan.
    expect(engine.plans.size).toBe(1);
    const open = WarningList.parse((await s.api('GET', `/projects/${PROJECT}/warnings`)).body);
    expect(open.items).toMatchObject([{ lead_id: warning.id, status: 'open', finding_id: null }]);
    expect(() => ctl.findings.get(leadFindingId(warning))).toThrow(/not found/);

    // File it: the engine promotes it, and it goes into verification like any suspect, planned by the engine.
    const filedWarning = await s.api('POST', `/projects/${PROJECT}/warnings/${warning.id}/actions`, { action: 'file' });
    expect(filedWarning.status).toBe(200);
    expect(filedWarning.body).toMatchObject({ lead_id: warning.id, status: 'promoted', finding_id: leadFindingId(warning) });
    expect(engine.paths()).toContain(`POST /leads/${warning.id}/promote`);
    await vi.waitFor(() => expect(engine.plans.size).toBe(2));
    await verification.idle();
    const second = [...engine.plans.values()][1]!;
    expect(second.req.suspect).toMatchObject({ finding_id: leadFindingId(warning), lead: { id: warning.id } });
    const listed = await s.api('GET', `/projects/${PROJECT}/warnings?status=promoted`);
    expect(listed.body).toMatchObject({ items: [{ lead_id: warning.id, status: 'promoted' }] });
    expect(await s.api('GET', `/projects/${PROJECT}/warnings`)).toMatchObject({ body: { items: [] } });
  });

  it('the map views read the engine’s map: the map, a screen’s detail and its observations', async () => {
    const engine = new FakeEngine();
    const { ctl, api } = await start(engine);
    await seedFixtures(ctl, fixtures());
    // Control sends its stored observations; the engine identifies the screens and serves the map.
    for (let i = 0; i < 100 && ctl.engineMap.store.pending() > 0; i++) await ctl.engineMap.sync();
    await ctl.engineMap.store.refresh(PROJECT);
    const theirs = engine
      .map(PROJECT)
      .screens.map((x) => x.id)
      .sort();
    expect(theirs.length).toBeGreaterThan(0);

    // The map view: the engine's screens, in the API's shape (what the dashboard's map views read).
    const map = await api('GET', `/projects/${PROJECT}/map`);
    expect(map.status).toBe(200);
    const snap = MapSnapshot.parse(map.body);
    expect(snap.screens.map((x) => x.id).sort()).toEqual(theirs);
    expect(snap.map_version).toBe(engine.map(PROJECT).map_version);
    expect(engine.paths().some((x) => x.startsWith('GET /map/snapshot'))).toBe(true);

    // A screen's detail view: the engine's screen, with control's raw observations under it.
    const screenId = theirs[0]!;
    const detail = await api('GET', `/screens/${screenId}`);
    expect(detail.status).toBe(200);
    expect(ScreenDetail.parse(detail.body)).toMatchObject({ screen: { id: screenId } });

    // The observations list: every one stored, each on an engine screen.
    const obs = await api('GET', `/projects/${PROJECT}/observations?limit=200`);
    expect(obs.status).toBe(200);
    const page = z.object({ items: z.array(ObservationView) }).parse(obs.body);
    expect(page.items.length).toBeGreaterThan(0);
    const total = all<{ n: number }>(ctl.db, 'SELECT COUNT(*) AS n FROM observations')[0]!.n;
    expect(page.items.length).toBe(Math.min(total, 200));
    for (const o of page.items) expect(theirs).toContain(o.member?.screen_id);
  });

  it('an engine on another contract version is refused with a clear error; nothing is sent', async () => {
    const engine = new FakeEngine();
    engine.versions = [99];
    const { ctl } = await start(engine);
    ctl.engineFacts.take(sampleFact({ id: 'afc_e2e0000201' }));

    const leads = await ctl.engineLeads.poll();
    expect(leads.stopped).toBe(
      'no common contract version: POST /hello: version_unsupported: no common version (the engine speaks contract 99; control speaks 1, 2)',
    );
    const facts = await ctl.engineFacts.flush();
    expect(facts).toMatchObject({ sent: 0, waiting: 1 });
    expect(facts.stopped).toBe(leads.stopped);
    const check = await ctl.engine.check();
    expect(check).toMatchObject({ enabled: true, reachable: true, health: null });
    expect(check.detail).toBe(leads.stopped);
    expect(new Set(engine.paths())).toEqual(new Set(['POST /hello']));
    expect(engine.facts.size).toBe(0);
  });
});
