// Findings follow the verdict: a finding is made from a lead only when its check has a verdict, the verdict maps one
// to one to the status of the finding and of the lead in the inbox, and leads with the same key as sent are one
// finding. Could not check makes no finding: the lead is open again with its reason.
import { FindingVerification, type Job, type LeadV2, SentLeads, type Verdict } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { SentLeads as LeadsAsSent } from '../src/engine/leads.js';
import { type LeadChecks, leadChecks } from '../src/engine/verification.js';
import { appPerAgent, serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { inputId, lead, plan, streamOf, verdict } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };
const SESSION = 'ses_followverdict01';
const STEP = 'stp_followverdict01';

type Srv = Awaited<ReturnType<typeof serverControl>>;
let srv: Srv | null = null;
afterEach(async () => {
  await srv?.cleanup();
  srv = null;
});

/** A running control with one engine run, and a session with one step in the job of that run. */
async function running(engine: FakeRecordEngine, withStep = true) {
  const s = await serverControl({
    config: recordEngineConfig(engine),
    env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
    fetch: (url: string | URL | Request, init?: RequestInit) => engine.fetch(String(url), init ?? {}),
  });
  srv = s;
  appPerAgent(s.control);
  const res = await fetch(`${s.url}/api/v1/projects/${PROJECT}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${s.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(FLEET),
  });
  expect(res.status).toBe(201);
  const run = (await res.json()) as { id: string };
  const ctl = s.control;
  const sent = ctl.sentLeads;
  const checks = leadChecks(ctl.checkerHost);
  if (!sent || !checks) throw new Error('control wired no leads as sent');
  const job = ctl.store.jobsOfRun(run.id)[0];
  if (!job) throw new Error('the run has no job');
  const f = fixtures();
  const session = f.sessions[0];
  const step = f.steps[0];
  if (!session || !step) throw new Error('the fixtures have no session or step');
  const agent = f.agents.find((a) => a.id === session.agent_id);
  if (agent)
    ctl.db
      .prepare('INSERT OR IGNORE INTO agents (id, name, platform, version, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(agent.id, agent.name, agent.platform, agent.version, agent.status, agent.created_at);
  ctl.store.putSession({ ...session, id: SESSION, job_id: job.id });
  if (withStep)
    ctl.store.putStep({
      ...step,
      id: STEP,
      session_id: SESSION,
      job_id: job.id,
      run_id: run.id,
      project_id: PROJECT,
      started_at: '2026-12-01T09:59:58.000Z',
      ended_at: '2026-12-01T10:00:02.000Z',
    });
  // The input the leads of these tests were triggered by: a record of the job, so the lead is known to come from it.
  const input = streamOf().input(0);
  ctl.store.records.append({ project_id: PROJECT, run_id: run.id, job_id: job.id, checker: 'engine' }, input, '2026-12-01T10:00:01.000Z');
  const before = count(ctl);
  return { s, ctl, run, job, sent, checks, store: ctl.store.leads, input: inputId(input), before };
}
type Running = Awaited<ReturnType<typeof running>>;

const count = (ctl: Srv['control']) =>
  (ctl.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE project_id = ?').get(PROJECT) as { n: number }).n;

/** Reads the leads, lets every open check take its steps, then lets the findings follow. */
async function settle(c: { sent: LeadsAsSent; checks: LeadChecks; ctl: Srv['control'] }): Promise<void> {
  await c.sent.sync();
  for (let i = 0; i < 3; i++) await c.checks.advance();
  c.ctl.findings.followVerdicts();
}

/** A lead that passed the gate, triggered by the input of the job, its plan and its verdict, served by the engine. */
function serve(c: Running, engine: FakeRecordEngine, over: Record<string, unknown>, judged?: Verdict): LeadV2 {
  const l = lead({ trigger: { input_id: c.input, seen_at_input_id: c.input, setup: [] }, ...over });
  engine.leads.set(PROJECT, [...(engine.leads.get(PROJECT) ?? []), l]);
  judge(engine, l, `plan:${l.id}`, judged);
  return l;
}

function judge(engine: FakeRecordEngine, l: LeadV2, planId: string, judged?: Verdict): void {
  engine.plans.set(l.id, plan({ plan_id: planId, lead_id: l.id }));
  if (judged) engine.verdicts.set(planId, { known: true, value: { ...judged, lead_id: l.id }, confidence: 1, source: 'judge' });
}

/** Lets the replay of the plan run to its end, and everything that follows from it. */
async function replayed(c: Running, planId: string, status: Job['status'] = 'completed'): Promise<void> {
  await settle(c);
  const jobId = c.store.plan(PROJECT, planId)?.job_id;
  if (!jobId) throw new Error(`the plan ${planId} has no replay job`);
  c.ctl.store.putJob({ ...c.ctl.store.job(jobId), status, ended_at: c.ctl.clock.now().toISOString() });
  await settle(c);
}

const stored = (c: Running, leadId: string) => {
  const l = c.store.get(PROJECT, leadId);
  if (!l) throw new Error(`no lead ${leadId}`);
  return l;
};
const findingOf = (c: Running, leadId: string) => {
  const id = stored(c, leadId).finding_id;
  if (!id) throw new Error(`the lead ${leadId} has no finding`);
  return c.ctl.findings.get(id);
};

describe('findings follow the verdict', () => {
  it('could not check leaves the lead open with its reason and creates no finding', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('could_not_check', ['unknown', 'unknown']));
    await replayed(c, `plan:${l.id}`);
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['judged']);
    expect(stored(c, l.id)).toMatchObject({ status: 'open', status_reason: 'diverged', finding_id: null });
    expect(count(c.ctl)).toBe(c.before);
    // And it stays that way, pass after pass.
    for (let i = 0; i < 3; i++) await settle(c);
    expect(stored(c, l.id).finding_id).toBeNull();
    expect(count(c.ctl)).toBe(c.before);
  });

  it.each([
    ['reproduced', ['violated', 'violated']],
    ['flaky', ['violated', 'clear']],
    ['not_reproduced', ['clear', 'clear']],
  ] as const)('a verdict of %s is the status of the lead and of its finding, one to one', async (type, attempts) => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict(type, attempts));
    await replayed(c, `plan:${l.id}`);
    expect(stored(c, l.id).status).toBe(type);
    const f = findingOf(c, l.id);
    expect(f).toMatchObject({
      status: type,
      project_id: PROJECT,
      expected: l.expectation.text,
      actual: l.observed.text,
      reported_session_id: SESSION,
      reported_step_id: STEP,
    });
    expect(f.history).toHaveLength(1);
    expect(f.history[0]).toMatchObject({ to: type, actor: 'control' });
    expect(count(c.ctl)).toBe(c.before + 1);
    // Nothing more is made of it on the next passes.
    for (let i = 0; i < 3; i++) await settle(c);
    expect(count(c.ctl)).toBe(c.before + 1);
    expect(c.ctl.findings.get(f.id).history).toHaveLength(1);
  });

  it('nothing reaches Findings without a verdict: an open lead, a held lead and a lead being checked have none', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = serve(c, engine, { id: 'lead:held', key: 'k:held', gate: { type: 'held', reason: 'expectation_unknown' } });
    const checking = serve(c, engine, { id: 'lead:checking', key: 'k:checking' });
    for (let i = 0; i < 3; i++) await settle(c);
    expect(stored(c, held.id)).toMatchObject({ status: 'open', finding_id: null });
    expect(stored(c, checking.id)).toMatchObject({ status: 'checking', finding_id: null });
    expect(count(c.ctl)).toBe(c.before);
  });

  it('leads with the same key as sent are one finding; a lead with another key is another finding', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const a = serve(c, engine, { id: 'lead:a', key: 'k:same' }, verdict('reproduced', ['violated', 'violated']));
    const b = serve(c, engine, { id: 'lead:b', key: 'k:same' }, verdict('reproduced', ['violated', 'violated']));
    const other = serve(
      c,
      engine,
      {
        id: 'lead:c',
        key: 'k:other',
        defect_key: { class: 'text_overflow', anchor: { type: 'element', value: 'el:cancel' }, screen_id: 'scr:settings' },
      },
      verdict('reproduced', ['violated', 'violated']),
    );
    await settle(c);
    for (const l of [a, b, other]) await replayed(c, `plan:${l.id}`);
    expect(count(c.ctl)).toBe(c.before + 2);
    expect(stored(c, b.id).finding_id).toBe(stored(c, a.id).finding_id);
    expect(stored(c, other.id).finding_id).not.toBe(stored(c, a.id).finding_id);
    expect(findingOf(c, a.id)).toMatchObject({ status: 'reproduced', occurrences: 2 });
    expect(findingOf(c, a.id).dedupe_key).not.toBe(findingOf(c, other.id).dedupe_key);
    expect(c.store.ofFinding(findingOf(c, a.id).id).map((l) => l.lead_id)).toEqual([a.id, b.id]);
  });

  it('a lead closed because its app instance failed a check leaves its finding, and the finding takes the verdict of the leads it has left', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const kept = serve(c, engine, { id: 'lead:kept', key: 'k:same' }, verdict('not_reproduced', ['clear', 'clear']));
    await settle(c);
    await replayed(c, `plan:${kept.id}`);
    const gone = serve(c, engine, { id: 'lead:gone', key: 'k:same' }, verdict('reproduced', ['violated', 'violated']));
    await settle(c);
    await replayed(c, `plan:${gone.id}`);
    const id = findingOf(c, kept.id).id;
    expect(findingOf(c, gone.id)).toMatchObject({ id, status: 'reproduced', occurrences: 2 });

    // The instance the second lead came from failed its check: the lead is closed for it.
    c.store.setStatus(PROJECT, gone.id, 'closed', 'app_unhealthy', c.ctl.clock.now().toISOString());
    for (let i = 0; i < 2; i++) {
      c.ctl.findings.followVerdicts();
      expect(stored(c, gone.id).finding_id).toBeNull();
      // "Reproduced" was said of the discarded lead only: the finding is what its other lead was judged.
      expect(c.ctl.findings.get(id)).toMatchObject({ status: 'not_reproduced', occurrences: 1 });
    }
    expect(c.ctl.findings.get(id).history.at(-1)?.note).toContain('app instance that failed a check');
  });

  it('a later verdict moves the finding with it; a finding a person has decided on stays where they put it', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('not_reproduced', ['clear', 'clear']));
    await replayed(c, `plan:${l.id}`);
    const id = findingOf(c, l.id).id;
    expect(c.ctl.findings.get(id).status).toBe('not_reproduced');
    // Checked again, with another plan: reproduced now.
    judge(engine, l, 'plan:again', verdict('reproduced', ['violated', 'violated']));
    c.checks.request(PROJECT, l.id);
    await replayed(c, 'plan:again');
    expect(stored(c, l.id)).toMatchObject({ status: 'reproduced', finding_id: id });
    expect(c.ctl.findings.get(id).status).toBe('reproduced');
    expect(c.ctl.findings.get(id).history.map((e) => e.to)).toEqual(['not_reproduced', 'reproduced']);
    expect(count(c.ctl)).toBe(c.before + 1);
    // A person rejects it; the next verdict is noted on it and does not move it.
    await c.ctl.findings.action(id, 'reject', 'not a bug for us');
    judge(engine, l, 'plan:third', verdict('flaky', ['violated', 'clear']));
    c.checks.request(PROJECT, l.id);
    await replayed(c, 'plan:third');
    expect(stored(c, l.id).status).toBe('flaky');
    const f = c.ctl.findings.get(id);
    expect(f.status).toBe('rejected');
    expect(f.history.at(-1)).toMatchObject({ from: 'rejected', to: 'rejected', actor: 'control' });
    expect(f.history.at(-1)?.note).toContain('flaky');
  });

  it('a judged lead whose step control does not hold makes no finding, and the lead says why', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine, false);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('reproduced', ['violated', 'violated']));
    await replayed(c, `plan:${l.id}`);
    expect(count(c.ctl)).toBe(c.before);
    expect(stored(c, l.id)).toMatchObject({ status: 'reproduced', finding_id: null });
    expect(stored(c, l.id).status_reason).toContain('no finding');
    // The step arrives: the finding is made, and the lead no longer says it has none.
    const step = fixtures().steps[0];
    if (!step) throw new Error('the fixtures have no step');
    c.ctl.store.putStep({
      ...step,
      id: STEP,
      session_id: SESSION,
      job_id: c.job.id,
      run_id: c.run.id,
      project_id: PROJECT,
      started_at: '2026-12-01T09:59:58.000Z',
      ended_at: '2026-12-01T10:00:02.000Z',
    });
    await settle(c);
    expect(findingOf(c, l.id)).toMatchObject({ status: 'reproduced', reported_step_id: STEP });
    expect(stored(c, l.id).status_reason).toBeNull();
  });

  it('the finding of a lead is not replayed the old way: a retry is a check of its lead', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('not_reproduced', ['clear', 'clear']));
    await replayed(c, `plan:${l.id}`);
    const id = findingOf(c, l.id).id;
    await expect(c.ctl.findings.action(id, 'retry_repro', null)).rejects.toThrow(/check of its lead/);
    await c.ctl.findingsFlow.sweep();
    expect(c.ctl.findings.get(id).status).toBe('not_reproduced');
    expect(c.ctl.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro' AND finding_id = ?").get(id)).toEqual({ n: 0 });
  });

  it('a check that could not say, judged last, does not hide the verdict before it', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('reproduced', ['violated', 'violated']));
    await replayed(c, `plan:${l.id}`);
    const id = findingOf(c, l.id).id;
    // Two more checks are judged before the findings follow again: not reproduced, then could not check.
    const follow = c.ctl.findings.followVerdicts.bind(c.ctl.findings);
    c.ctl.findings.followVerdicts = () => {};
    judge(engine, l, 'plan:second', verdict('not_reproduced', ['clear', 'clear']));
    c.checks.request(PROJECT, l.id);
    await replayed(c, 'plan:second');
    judge(engine, l, 'plan:third', verdict('could_not_check', ['unknown', 'unknown']));
    c.checks.request(PROJECT, l.id);
    await replayed(c, 'plan:third');
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.verdict?.verdict.type)).toEqual([
      'reproduced',
      'not_reproduced',
      'could_not_check',
    ]);
    follow();
    expect(stored(c, l.id)).toMatchObject({ status: 'open', status_reason: 'diverged', finding_id: id });
    expect(c.ctl.findings.get(id).status).toBe('not_reproduced');
  });

  it('the finding of a lead is not shown as work in the queue of the old flow', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('reproduced', ['violated', 'violated']));
    await replayed(c, `plan:${l.id}`);
    const id = findingOf(c, l.id).id;
    expect(JSON.stringify(c.ctl.pipeline.build(PROJECT))).not.toContain(id);
  });
});

describe('one lead shape', () => {
  const api = async (c: Running, path: string, body?: unknown) => {
    const res = await fetch(`${c.s.url}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${c.s.apiToken}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const inbox = async (c: Running) => SentLeads.parse((await api(c, `/projects/${PROJECT}/leads`)).body).leads;

  it('a lead the engine raises on contract 2 shows in the inbox and its verdict in the finding', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(c, engine, { id: 'lead:1', key: 'k:1' }, verdict('reproduced', ['violated', 'violated']));
    await replayed(c, `plan:${l.id}`);
    const f = findingOf(c, l.id);

    const leads = await inbox(c);
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({
      lead_id: l.id,
      checker: 'engine',
      status: 'reproduced',
      verdict: { type: 'reproduced' },
      finding_id: f.id,
      read_only: false,
      lead: l,
    });

    const shown = FindingVerification.parse((await api(c, `/findings/${f.id}/verification`)).body);
    expect(shown).toMatchObject({ finding_id: f.id, read_only: false });
    expect(shown.checks).toHaveLength(1);
    expect(shown.checks[0]).toMatchObject({
      lead_id: l.id,
      state: 'judged',
      waiting: null,
      strategies: ['full_path'],
      verdict: { lead_id: l.id, verdict: { type: 'reproduced' } },
    });
    expect(shown.checks[0]?.verdict?.attempts.map((a) => a.judgement.result)).toEqual(['violated', 'violated']);
  });

  it('a person dismisses a lead and asks for its check by the id it was sent with', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = serve(c, engine, { id: 'lead:held', key: 'k:held', gate: { type: 'held', reason: 'expectation_unknown' } });
    const open = serve(c, engine, { id: 'lead:open', key: 'k:open' }, verdict('could_not_check', ['unknown']));
    await replayed(c, `plan:${open.id}`);
    expect(stored(c, open.id).status).toBe('open');

    const actions = `/projects/${PROJECT}/leads/actions`;
    // A held lead is never checked: asking is refused, and it stays as it is.
    expect((await api(c, actions, { action: 'check', lead_ids: [held.id] })).status).toBe(409);
    const checked = await api(c, actions, { action: 'check', lead_ids: [open.id] });
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({ items: [{ lead_id: open.id, status: 'checking' }] });
    const dismissed = await api(c, actions, { action: 'dismiss', lead_ids: [held.id, open.id] });
    expect(dismissed.body).toMatchObject({
      items: [
        { lead_id: held.id, status: 'dismissed' },
        { lead_id: open.id, status: 'dismissed' },
      ],
    });
    expect((await inbox(c)).map((x) => x.status)).toEqual(['dismissed', 'dismissed']);
    expect((await api(c, actions, { action: 'dismiss', lead_ids: ['lead:none'] })).status).toBe(404);
  });
});
