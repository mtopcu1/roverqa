// Leads and verdicts as sent: the leads of a checker enter the one inbox as they were sent, grouped by the key they
// came with; the check of a lead is asked for by its id; the verdict and the judgement of every attempt are stored
// and shown as sent. Control computes no key, translates no id and makes up no record.
import { type ControlMessage, type Job, type LeadV2, newRecordId, SentLeads as SentLeadList, type Verdict } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { sentLeadInbox } from '../src/engine/inbox.js';
import type { SentLeads } from '../src/engine/leads.js';
import { type LeadChecks, leadChecks } from '../src/engine/verification.js';
import { NOT_SURE_CLICKABLE } from '../src/engine/warnings.js';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl } from './helpers/control.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { lead, plan, streamOf, verdict } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Log = { level: string; msg: string; extra: Record<string, unknown> };

let srv: Srv | null = null;
const agents: FakeAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await srv?.cleanup();
  srv = null;
});

/** A running control with one engine run in the project. */
async function running(engine: FakeRecordEngine) {
  const logs: Log[] = [];
  const s = await serverControl({
    log: (level, msg, extra) => void logs.push({ level, msg, extra: extra ?? {} }),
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
  const run = (await res.json()) as { id: string; checker: string };
  expect(run.checker).toBe('engine');
  const sent = s.control.sentLeads;
  const checks = leadChecks(s.control.checkerHost);
  if (!sent || !checks) throw new Error('control wired no leads as sent');
  return { s, ctl: s.control, run, logs, sent, checks, store: s.control.store.leads };
}
type Running = Awaited<ReturnType<typeof running>>;

/** Reads the leads and lets every open check take its steps until nothing moves. */
async function settle(c: { sent: SentLeads; checks: LeadChecks }): Promise<void> {
  await c.sent.sync();
  for (let i = 0; i < 3; i++) await c.checks.advance();
}

const inbox = (c: Running) => sentLeadInbox(c.store, PROJECT, c.sent.waiting(PROJECT));
const item = (c: Running, leadId: string) => {
  const found = inbox(c)
    .groups.flatMap((g) => g.leads)
    .find((l) => l.lead_id === leadId);
  if (!found) throw new Error(`the inbox has no lead ${leadId}`);
  return found;
};
const verifyCalls = (engine: FakeRecordEngine) => engine.calls.filter((call) => call.startsWith('POST /leads/'));
const verifyOf = (leadId: string) => `POST /leads/${encodeURIComponent(leadId)}/verify`;

/** How many replay jobs there are, whatever their state. */
const replayJobs = (c: Running) => c.ctl.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get();

/** The replay job of the plan, as stored. */
function replayJob(c: Running, planId: string): Job {
  const jobId = c.store.plan(PROJECT, planId)?.job_id;
  if (!jobId) throw new Error(`the plan ${planId} has no replay job`);
  return c.ctl.store.job(jobId);
}

function endJob(c: Running, job: Job, status: Job['status'] = 'completed'): void {
  c.ctl.store.putJob({ ...job, status, ended_at: c.ctl.clock.now().toISOString() });
}

/** A lead that passed the gate, its plan and (when given) its verdict, served by the engine. */
function serve(engine: FakeRecordEngine, over: Record<string, unknown> = {}, judged?: Verdict): LeadV2 {
  const l = lead(over);
  engine.leads.set(PROJECT, [...(engine.leads.get(PROJECT) ?? []), l]);
  const planId = `plan:${l.id}`;
  engine.plans.set(l.id, plan({ plan_id: planId, lead_id: l.id }));
  if (judged) engine.verdicts.set(planId, { known: true, value: { ...judged, lead_id: l.id }, confidence: 1, source: 'judge' });
  return l;
}

describe('leads enter the one inbox as sent', () => {
  it('a lead with a held gate is shown with its reason and is never sent to verification', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = serve(engine, {
      id: 'lead:held',
      key: 'k:held',
      gate: { type: 'held', reason: 'confidence under the limit of the expectation' },
    });
    const passed = serve(engine, { id: 'lead:passed', key: 'k:passed' });
    await settle(c);

    // Nothing is left out: the held lead is in the inbox, with the reason as sent.
    expect(item(c, held.id)).toMatchObject({
      status: 'open',
      gate: { held: true, reason: 'confidence under the limit of the expectation', text: null },
      lead: held,
      checks: [],
    });
    expect(item(c, passed.id).gate).toEqual({ held: false, reason: null, text: null });
    // Only the lead that passed was sent to verification.
    expect(verifyCalls(engine)).toEqual([verifyOf(passed.id)]);
    expect(c.store.checksOf(PROJECT, held.id)).toEqual([]);

    // Not by a person either: the request is refused with the reason, and the checker is not asked.
    expect(() => c.checks.request(PROJECT, held.id)).toThrow(/is held \(confidence under the limit of the expectation\)/);
    // And not later: the lead is read again on every pass.
    for (let i = 0; i < 3; i++) await settle(c);
    expect(verifyCalls(engine).filter((call) => call === verifyOf(held.id))).toEqual([]);
    expect(c.store.checksOf(PROJECT, held.id)).toEqual([]);
    expect(item(c, held.id).status).toBe('open');
  });

  it('a warning lead shows "not sure this is clickable" and is not checked', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const warning = serve(engine, { id: 'lead:warning', key: 'k:warning', gate: { type: 'held', reason: 'expectation_unknown' } });
    await settle(c);
    expect(NOT_SURE_CLICKABLE).toBe('not sure this is clickable');
    expect(item(c, warning.id).gate).toEqual({ held: true, reason: 'expectation_unknown', text: NOT_SURE_CLICKABLE });
    expect(verifyCalls(engine)).toEqual([]);
    expect(() => c.checks.request(PROJECT, warning.id)).toThrow(/is held \(expectation_unknown\)/);
  });

  it('leads are grouped by the key they came with, claims included, and stored exactly as sent', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = { type: 'held', reason: 'confidence under the limit of the expectation' };
    // The same defect seen in two states, and claimed by an agent: one key, one group.
    const a = serve(engine, { id: 'lead:a', key: 'k:overflow', gate: held, state_id: 'st:settings:dialog-open' });
    const b = serve(engine, { id: 'lead:b', key: 'k:overflow', gate: held, state_id: 'st:settings:dialog-closed' });
    const claim = serve(engine, { id: 'lead:claim', key: 'k:overflow', gate: held, oracle: 'claim', report_id: newRecordId('report') });
    const other = serve(engine, {
      id: 'lead:other',
      key: 'k:contrast',
      gate: held,
      defect_key: { class: 'low_contrast', anchor: { type: 'element', value: 'el:hint' } },
    });
    await settle(c);
    const shown = inbox(c);
    expect(shown.groups.map((g) => [g.key, g.leads.map((l) => l.lead_id)])).toEqual([
      ['k:overflow', [a.id, b.id, claim.id]],
      ['k:contrast', [other.id]],
    ]);
    expect(shown.groups[0]?.defect_key).toEqual(a.defect_key);
    expect(shown.key_problems).toEqual([]);
    // As sent: the whole lead, its id and its key, byte for byte.
    for (const l of [a, b, claim, other]) expect(c.store.get(PROJECT, l.id)?.lead).toEqual(l);
    expect(item(c, claim.id).lead.oracle).toBe('claim');
  });

  it('control derives no key: leads whose key and defect key disagree stay grouped as sent, and the disagreement is shown', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = { type: 'held', reason: 'confidence under the limit of the expectation' };
    // One defect key under two keys: control does not merge them under a key of its own.
    serve(engine, { id: 'lead:a', key: 'k:one', gate: held });
    serve(engine, { id: 'lead:b', key: 'k:two', gate: held });
    await settle(c);
    const shown = inbox(c);
    expect(shown.groups.map((g) => g.key)).toEqual(['k:one', 'k:two']);
    expect(shown.key_problems).toMatchObject([{ lead_id: 'lead:b', other_lead_id: 'lead:a', rule: 'same_defect_other_key' }]);
  });

  it('leads are read page by page from the stored cursor, and a lead sent again keeps its status and is checked once', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = { type: 'held', reason: 'confidence under the limit of the expectation' };
    for (let i = 0; i < 150; i++) serve(engine, { id: `lead:${i}`, key: `k:${i}`, gate: held });
    await settle(c);
    expect(c.store.list(PROJECT)).toHaveLength(150);
    expect(c.store.cursor(PROJECT, 'engine')).toBe('100');
    const first = serve(engine, { id: 'lead:late', key: 'k:late' }, verdict('reproduced', ['violated', 'violated']));
    await settle(c);
    endJob(c, replayJob(c, `plan:${first.id}`));
    await settle(c);
    expect(item(c, first.id).status).toBe('reproduced');
    // The engine sends it again with one more sighting: stored as sent, same status, no second check.
    const again = { ...first, sightings: [{ input_id: newRecordId('input'), state_id: first.state_id }] };
    engine.leads.set(PROJECT, [...(engine.leads.get(PROJECT) ?? []).filter((l) => l.id !== first.id), again as LeadV2]);
    await settle(c);
    expect(item(c, first.id)).toMatchObject({ status: 'reproduced', lead: again });
    expect(c.store.checksOf(PROJECT, first.id)).toHaveLength(1);
    expect(verifyCalls(engine)).toEqual([verifyOf(first.id)]);
  });

  it('a lead says which run and job it came from when control holds the input that triggered it', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const agent = new FakeAgent({ url: c.s.url, token: c.s.agentToken });
    agents.push(agent);
    await agent.connect();
    const assign = await agent.waitFor((m) => m.type === 'job.assign', { includePast: true });
    if (assign.type !== 'job.assign') throw new Error('no job');
    const jobId = assign.payload.job.id;
    agent.durable('job.accepted', { job_id: jobId });
    const record = streamOf().input(0);
    if (record.type !== 'input') throw new Error('not an input');
    const seq = agent.nextSeq++;
    agent.outbox.push({ seq, type: 'stream.record' as never, payload: { job_id: jobId, record } });
    agent.sendRaw('stream.record', { job_id: jobId, record }, seq);
    await agent.acked(seq);
    const held = { type: 'held', reason: 'confidence under the limit of the expectation' };
    const trigger = (inputId: string) => ({ input_id: inputId, seen_at_input_id: inputId, setup: [] });
    serve(engine, { id: 'lead:known', key: 'k:1', gate: held, trigger: trigger(record.input.id) });
    serve(engine, { id: 'lead:elsewhere', key: 'k:2', gate: held, trigger: trigger(newRecordId('input')) });
    await settle(c);
    expect(item(c, 'lead:known')).toMatchObject({ run_id: c.run.id, job_id: jobId, checker: 'engine' });
    expect(item(c, 'lead:elsewhere')).toMatchObject({ run_id: null, job_id: null });
  });

  it('the sidebar counts the keys, as sent, that still have an open lead', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const held = { type: 'held', reason: 'confidence under the limit of the expectation' };
    serve(engine, { id: 'lead:a1', key: 'k:a', gate: held });
    serve(engine, { id: 'lead:a2', key: 'k:a', gate: held });
    serve(engine, { id: 'lead:b1', key: 'k:b', gate: held });
    await settle(c);
    const counts = async () => {
      const res = await fetch(`${c.s.url}/api/v1/projects/${PROJECT}/nav-counts`, { headers: { authorization: `Bearer ${c.s.apiToken}` } });
      return ((await res.json()) as { leads_new: number }).leads_new;
    };
    expect(await counts()).toBe(2);
    c.store.setStatus(PROJECT, 'lead:b1', 'dismissed', 'not a problem', c.ctl.clock.now().toISOString());
    expect(await counts()).toBe(1);
  });
});

describe('the check of a lead', () => {
  it('is asked for by the lead id as sent; the plan is stored as sent and one replay job carries it to an agent', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    // An id only its checker can read: control sends it back unchanged.
    const l = serve(engine, { id: 'lead:7F.a-b_c:9', key: 'k:1' });
    await settle(c);
    expect(verifyCalls(engine)).toEqual([verifyOf(l.id)]);
    const sentPlan = engine.plans.get(l.id);
    const [check] = c.store.checksOf(PROJECT, l.id);
    expect(check).toMatchObject({ state: 'running', verdict: null, waiting: null });
    expect(c.store.plansOf(check?.id ?? '').map((p) => p.plan)).toEqual([sentPlan]);
    expect(item(c, l.id)).toMatchObject({ status: 'checking', checks: [{ state: 'running', plans: [{ plan: sentPlan }] }] });

    const job = replayJob(c, `plan:${l.id}`);
    expect(job).toMatchObject({ kind: 'repro', run_id: null, finding_id: null, status: 'queued', persona_id: 'per_explorer' });
    // Its checker is the checker of the lead.
    expect(c.ctl.checkerHost.checkers.forJob(job.id).checker).toMatchObject({ known: true, value: 'engine' });
    // More passes queue nothing more while the job has not ended.
    for (let i = 0; i < 3; i++) await settle(c);
    expect(c.store.plansOf(check?.id ?? '')).toHaveLength(1);
    expect(verifyCalls(engine)).toEqual([verifyOf(l.id)]);

    const agent = new FakeAgent({ url: c.s.url, token: c.s.agentToken });
    agents.push(agent);
    await agent.connect();
    c.ctl.runs.tick();
    const assign = await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.id === job.id, { includePast: true });
    expect((assign as Extract<ControlMessage, { type: 'job.assign' }>).payload.plan).toEqual(sentPlan);
  });

  it.each([
    ['reproduced', ['violated', 'violated', 'unknown'], 'reproduced', null],
    ['not_reproduced', ['clear', 'clear'], 'not_reproduced', null],
    ['flaky', ['violated', 'clear', 'violated'], 'flaky', null],
    ['could_not_check', ['unknown', 'unknown', 'unknown'], 'open', 'diverged'],
  ] as const)(
    'the verdict %s and its attempt judgements are stored as sent, and the lead takes its status one to one',
    async (type, attempts, status, reason) => {
      const engine = new FakeRecordEngine();
      const c = await running(engine);
      const judged = verdict(type, attempts);
      const l = serve(engine, { id: 'lead:1', key: 'k:1' }, judged);
      await settle(c);
      // The verdict is not asked for while the replay runs.
      expect(engine.calls.filter((call) => call.includes('/verdict'))).toEqual([]);
      endJob(c, replayJob(c, `plan:${l.id}`));
      await settle(c);
      const shown = item(c, l.id);
      expect(shown).toMatchObject({ status, status_reason: reason });
      expect(shown.checks).toHaveLength(1);
      expect(shown.checks[0]).toMatchObject({ state: 'judged', waiting: null });
      // As sent: every attempt with its judgement, the unknown ones included.
      expect(shown.checks[0]?.verdict).toEqual({ ...judged, lead_id: l.id });
      expect(shown.checks[0]?.verdict?.attempts.map((a) => a.judgement.result)).toEqual([...attempts]);
      // Judged once: later passes ask nothing more.
      const asked = engine.calls.length;
      await c.checks.advance();
      expect(engine.calls.length).toBe(asked);
    },
  );

  it('waits for an engine that cannot answer, with the reason and without a time limit, and makes up no plan and no verdict', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' }, verdict('reproduced', ['violated', 'violated']));
    // Stored as a page is stored, with its check still to come; then the engine is gone before the first step of the
    // check. Pass after pass, the check stays asked for, with the reason, and nothing is put in its place.
    c.store.put(l, { project_id: PROJECT, checker: 'engine', run_id: c.run.id, job_id: null }, '2026-12-01T10:00:00.000Z');
    engine.down = true;
    for (let i = 0; i < 10; i++) await c.checks.advance();
    const [check] = c.store.checksOf(PROJECT, l.id);
    expect(check).toMatchObject({ state: 'requested', verdict: null, waiting: { known: false, reason: 'infra' } });
    expect(c.store.plansOf(check?.id ?? '')).toEqual([]);
    expect(item(c, l.id).status).toBe('checking');
    // The leads cannot be read either, and the inbox says so; the ones it has stay.
    await c.sent.sync();
    expect(inbox(c).waiting).toMatchObject([{ checker: 'engine', unknown: { reason: 'infra' } }]);
    expect(inbox(c).groups).toHaveLength(1);

    engine.down = false;
    await settle(c);
    expect(inbox(c).waiting).toEqual([]);
    const job = replayJob(c, `plan:${l.id}`);
    endJob(c, job);
    // Away again when the verdict is due: the check waits again and the lead stays where it is.
    engine.down = true;
    for (let i = 0; i < 3; i++) await c.checks.advance();
    expect(c.store.check(check?.id ?? '')).toMatchObject({ state: 'running', verdict: null, waiting: { reason: 'infra' } });
    expect(item(c, l.id).status).toBe('checking');
    engine.down = false;
    await settle(c);
    expect(item(c, l.id)).toMatchObject({ status: 'reproduced', checks: [{ state: 'judged', waiting: null }] });
    expect(c.store.plansOf(check?.id ?? '')).toHaveLength(1);
  });

  it('an engine that holds no plan for a lead (404) has answered: the check ends could not check, and nobody asks it again', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    engine.plans.delete(l.id);
    await settle(c);
    const [check] = c.store.checksOf(PROJECT, l.id);
    expect(check).toMatchObject({
      state: 'judged',
      waiting: null,
      verdict: { verdict: { type: 'could_not_check', reason: { reason: 'not_applicable' } } },
    });
    expect(c.store.plansOf(check?.id ?? '')).toEqual([]);
    expect(item(c, l.id)).toMatchObject({ status: 'open', status_reason: expect.stringContaining('not_applicable') });
    // The engine answered: the inbox does not wait on it, and later passes ask nothing more.
    expect(inbox(c).waiting).toEqual([]);
    for (let i = 0; i < 3; i++) await settle(c);
    expect(verifyCalls(engine)).toEqual([verifyOf(l.id)]);
  });

  it('a verdict that is not known yet keeps the check open with the reason as sent, and a further plan of the checker is replayed', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    await settle(c);
    endJob(c, replayJob(c, `plan:${l.id}`));
    await settle(c);
    const [check] = c.store.checksOf(PROJECT, l.id);
    expect(check).toMatchObject({
      state: 'running',
      waiting: { known: false, reason: 'evidence_missing', detail: 'no attempt is judged yet' },
    });
    expect(c.store.plansOf(check?.id ?? '')).toHaveLength(1);
    // The checker wants another strategy replayed: its next plan is stored and queued like the first.
    const next = plan({ plan_id: 'plan:next', lead_id: l.id, strategy: 'from_start' });
    engine.plans.set(l.id, next);
    engine.verdicts.set('plan:next', {
      known: true,
      value: { ...verdict('flaky', ['violated', 'clear']), lead_id: l.id },
      confidence: 1,
      source: 'judge',
    });
    await settle(c);
    expect(c.store.plansOf(check?.id ?? '').map((p) => p.plan.plan_id)).toEqual([`plan:${l.id}`, 'plan:next']);
    expect(c.store.plan(PROJECT, 'plan:next')?.plan).toEqual(next);
    endJob(c, replayJob(c, 'plan:next'));
    await settle(c);
    expect(item(c, l.id)).toMatchObject({ status: 'flaky', checks: [{ state: 'judged' }] });
  });

  it('a plan or a verdict of another lead is refused: nothing is replayed and nothing is stored for it', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    engine.plans.set(l.id, plan({ plan_id: 'plan:foreign', lead_id: 'lead:someone-else' }));
    await settle(c);
    const [check] = c.store.checksOf(PROJECT, l.id);
    expect(check).toMatchObject({ state: 'requested', waiting: { known: false } });
    expect(c.store.plansOf(check?.id ?? '')).toEqual([]);
    expect(c.logs.some((log) => log.msg.includes('a plan that is not its own'))).toBe(true);

    engine.plans.set(l.id, plan({ plan_id: 'plan:own', lead_id: l.id }));
    engine.verdicts.set('plan:own', {
      known: true,
      value: verdict('reproduced', ['violated', 'violated'], { lead_id: 'lead:someone-else' }),
      confidence: 1,
      source: 'judge',
    });
    await settle(c);
    endJob(c, replayJob(c, 'plan:own'));
    await settle(c);
    expect(c.store.check(check?.id ?? '')).toMatchObject({ state: 'running', verdict: null });
    expect(item(c, l.id).status).toBe('checking');
    expect(c.logs.some((log) => log.msg.includes('the verdict of another lead'))).toBe(true);
  });

  it('the leads route serves a lead as sent: its gate, its sightings, and the reason of a verdict of could not check', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const sightings = [{ input_id: newRecordId('input'), state_id: 'state:again' }];
    const l = serve(engine, { id: 'lead:1', key: 'k:1', sightings }, verdict('could_not_check', ['unknown']));
    const held = serve(engine, { id: 'lead:held', key: 'k:held', gate: { type: 'held', reason: 'expectation_unknown' } });
    await settle(c);
    endJob(c, replayJob(c, `plan:${l.id}`));
    await settle(c);
    const res = await fetch(`${c.s.url}/api/v1/projects/${PROJECT}/leads`, { headers: { authorization: `Bearer ${c.s.apiToken}` } });
    expect(res.status).toBe(200);
    const body = SentLeadList.parse(await res.json());
    expect(body.waiting).toEqual([]);
    expect(body.leads.map((x) => x.lead_id)).toEqual([l.id, held.id]);
    expect(body.leads[0]).toMatchObject({
      checker: 'engine',
      run_id: null,
      status: 'open',
      verdict: { type: 'could_not_check', reason: { known: false, reason: 'diverged' } },
      gate: { held: false, reason: null },
      lead: { sightings },
    });
    expect(body.leads[1]).toMatchObject({ status: 'open', verdict: null, gate: { held: true, reason: 'expectation_unknown' } });
  });

  it('a person can ask for the check of an open lead again, and a dismissed lead is not checked', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' }, verdict('could_not_check', ['unknown']));
    await settle(c);
    endJob(c, replayJob(c, `plan:${l.id}`));
    await settle(c);
    expect(item(c, l.id)).toMatchObject({ status: 'open', status_reason: 'diverged' });
    // Open again after "could not check": not checked again by itself, but a person can ask.
    expect(verifyCalls(engine)).toHaveLength(1);
    engine.plans.set(l.id, plan({ plan_id: 'plan:second', lead_id: l.id }));
    const second = c.checks.request(PROJECT, l.id);
    // Asking twice keeps the one open check.
    expect(c.checks.request(PROJECT, l.id).id).toBe(second.id);
    await settle(c);
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['judged', 'running']);
    const job = replayJob(c, 'plan:second');

    expect(c.checks.dismiss(PROJECT, l.id).status).toBe('dismissed');
    expect(c.store.check(second.id)?.state).toBe('stopped');
    expect(c.ctl.store.job(job.id).status).toBe('cancelled');
    expect(() => c.checks.request(PROJECT, l.id)).toThrow(/is dismissed/);
    expect(() => c.checks.request(PROJECT, 'lead:nobody')).toThrow(/not found/);
    const asked = engine.calls.filter((call) => !call.startsWith('GET /leads')).length;
    await settle(c);
    expect(engine.calls.filter((call) => !call.startsWith('GET /leads')).length).toBe(asked);
    expect(item(c, l.id).status).toBe('dismissed');
  });

  it('a lead whose gate turns held while its check waits is not sent to verification: the check stops', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    await c.sent.sync();
    engine.down = true;
    for (let i = 0; i < 3; i++) await c.checks.advance();
    engine.down = false;
    const before = verifyCalls(engine).length;
    const [check] = c.store.checksOf(PROJECT, l.id);
    // Still asked for, or already planned: either way the lead is sent again, held, before the next step.
    engine.leads.set(PROJECT, [{ ...l, gate: { type: 'held', reason: 'confidence under the limit of the expectation' } }]);
    await c.sent.sync();
    for (let i = 0; i < 3; i++) await c.checks.advance();
    expect(c.store.check(check?.id ?? '')?.state).toBe('stopped');
    expect(verifyCalls(engine).length).toBe(before);
    expect(item(c, l.id)).toMatchObject({
      status: 'open',
      status_reason: 'the lead is held (confidence under the limit of the expectation)',
      gate: { held: true },
    });
    for (let i = 0; i < 3; i++) await settle(c);
    expect(verifyCalls(engine).length).toBe(before);
  });

  it('a lead that passed the gate and was stored without a check (control stopped in between) gets its check on the next pass', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = lead({ id: 'lead:stored', key: 'k:1' });
    engine.plans.set(l.id, plan({ plan_id: 'plan:stored', lead_id: l.id }));
    // Stored as a page is stored, and nothing after it ran.
    c.store.put(l, { project_id: PROJECT, checker: 'engine', run_id: c.run.id, job_id: null }, '2026-12-01T10:00:00.000Z');
    c.store.put(
      lead({ id: 'lead:held', key: 'k:2', gate: { type: 'held', reason: 'expectation_unknown' } }),
      { project_id: PROJECT, checker: 'engine', run_id: c.run.id, job_id: null },
      '2026-12-01T10:00:00.000Z',
    );
    await c.checks.advance();
    await c.checks.advance();
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['running']);
    expect(c.store.checksOf(PROJECT, 'lead:held')).toEqual([]);
    expect(verifyCalls(engine)).toEqual([verifyOf(l.id)]);
  });

  it.each(['failed', 'cancelled', 'blocked'] as const)(
    'a replay job that %s with no verdict from the checker stops the check: the lead is open with the reason and can be checked again',
    async (end) => {
      const engine = new FakeRecordEngine();
      const c = await running(engine);
      const l = serve(engine, { id: 'lead:1', key: 'k:1' });
      await settle(c);
      endJob(c, replayJob(c, `plan:${l.id}`), end);
      await settle(c);
      const [check] = c.store.checksOf(PROJECT, l.id);
      expect(check).toMatchObject({ state: 'stopped', verdict: null });
      expect(item(c, l.id)).toMatchObject({
        status: 'open',
        status_reason: `the replay job ended ${end} and the checker has no verdict (evidence_missing: no attempt is judged yet)`,
      });
      // Nothing is asked of the checker for a stopped check, and the lead is not checked again by itself.
      const asked = engine.calls.filter((call) => !call.startsWith('GET /leads')).length;
      for (let i = 0; i < 3; i++) await settle(c);
      expect(engine.calls.filter((call) => !call.startsWith('GET /leads')).length).toBe(asked);
      // A person asks again: a new check, and a new plan of the checker is replayed.
      engine.plans.set(l.id, plan({ plan_id: 'plan:again', lead_id: l.id }));
      const again = c.checks.request(PROJECT, l.id);
      expect(again.id).not.toBe(check?.id);
      await settle(c);
      expect(replayJob(c, 'plan:again').status).toBe('queued');
    },
  );

  it('a replay job that failed after the checker got enough to judge still gets its verdict as sent', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' }, verdict('flaky', ['violated', 'clear']));
    await settle(c);
    endJob(c, replayJob(c, `plan:${l.id}`), 'failed');
    await settle(c);
    expect(item(c, l.id)).toMatchObject({ status: 'flaky', checks: [{ state: 'judged' }] });
  });

  it('a checker that has no new plan for a lead it could not check answers the next check with the verdict of that plan, and nothing is replayed twice', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const judged = verdict('could_not_check', ['unknown', 'unknown']);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' }, judged);
    await settle(c);
    endJob(c, replayJob(c, `plan:${l.id}`));
    await settle(c);
    expect(item(c, l.id).status).toBe('open');
    // The same plan id comes back for the second check.
    c.checks.request(PROJECT, l.id);
    await settle(c);
    const checks = c.store.checksOf(PROJECT, l.id);
    expect(checks.map((check) => check.state)).toEqual(['judged', 'judged']);
    expect(checks[1]?.verdict).toEqual({ ...judged, lead_id: l.id });
    expect(c.store.plansOf(checks[1]?.id ?? '')).toEqual([]);
    expect(item(c, l.id)).toMatchObject({ status: 'open', status_reason: 'diverged' });
    expect(replayJobs(c)).toEqual({ n: 1 });
  });

  it('while records of the replay still wait for the engine, no further plan is asked for', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    await settle(c);
    const job = replayJob(c, `plan:${l.id}`);
    // A record of the replay that the engine has not taken.
    c.ctl.store.records.append(
      { project_id: PROJECT, run_id: null, job_id: job.id, checker: 'engine' },
      streamOf().input(0),
      c.ctl.clock.now().toISOString(),
    );
    endJob(c, job);
    await c.checks.advance();
    await c.checks.advance();
    expect(verifyCalls(engine)).toEqual([verifyOf(l.id)]);
    expect(c.store.checksOf(PROJECT, l.id)[0]).toMatchObject({ state: 'running', waiting: { reason: 'evidence_missing' } });
    // Delivered: now the checker is asked what to replay next.
    await c.ctl.recordForwarder.flush();
    await c.checks.advance();
    expect(verifyCalls(engine)).toEqual([verifyOf(l.id), verifyOf(l.id)]);
  });

  it('a lead that turns held with its replay still queued: the replay is cancelled, and a new check follows by itself once the lead passes again', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    await settle(c);
    expect(replayJob(c, `plan:${l.id}`).status).toBe('queued');
    engine.leads.set(PROJECT, [{ ...l, gate: { type: 'held', reason: 'expectation_unknown' } }]);
    await settle(c);
    expect(replayJob(c, `plan:${l.id}`)).toMatchObject({ status: 'cancelled', outcome_summary: 'the lead is held (expectation_unknown)' });
    expect(item(c, l.id)).toMatchObject({ status: 'open', status_reason: 'the lead is held (expectation_unknown)' });
    // Sent again, passed: checked again without anybody asking. The checker still has the same plan, which never
    // ran: it is replayed now, and its verdict answers the new check.
    engine.leads.set(PROJECT, [l]);
    await settle(c);
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['stopped', 'requested']);
    expect(item(c, l.id).status).toBe('checking');
    const again = replayJob(c, `plan:${l.id}`);
    expect(again.status).toBe('queued');
    expect(replayJobs(c)).toEqual({ n: 2 });
    const judged = verdict('reproduced', ['violated', 'violated']);
    engine.verdicts.set(`plan:${l.id}`, { known: true, value: { ...judged, lead_id: l.id }, confidence: 1, source: 'judge' });
    endJob(c, again);
    await settle(c);
    expect(item(c, l.id)).toMatchObject({ status: 'reproduced', checks: [{ state: 'stopped' }, { state: 'judged' }] });
    expect(replayJobs(c)).toEqual({ n: 2 });
  });

  it('a replay job that failed with records still on their way is not given up: the verdict that follows them is stored as sent', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    await settle(c);
    const job = replayJob(c, `plan:${l.id}`);
    c.ctl.store.records.append(
      { project_id: PROJECT, run_id: null, job_id: job.id, checker: 'engine' },
      streamOf().input(0),
      c.ctl.clock.now().toISOString(),
    );
    endJob(c, job, 'failed');
    await c.checks.advance();
    await c.checks.advance();
    expect(c.store.checksOf(PROJECT, l.id)[0]).toMatchObject({ state: 'running', waiting: { reason: 'evidence_missing' } });
    await c.ctl.recordForwarder.flush();
    const judged = verdict('reproduced', ['violated', 'violated']);
    engine.verdicts.set(`plan:${l.id}`, { known: true, value: { ...judged, lead_id: l.id }, confidence: 1, source: 'judge' });
    await c.checks.advance();
    expect(item(c, l.id)).toMatchObject({ status: 'reproduced', checks: [{ state: 'judged' }] });
  });

  it('asked again after a lost replay, a checker with the same plan and no verdict for it does not leave the check hanging: it stops with the reason', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, { id: 'lead:1', key: 'k:1' });
    await settle(c);
    endJob(c, replayJob(c, `plan:${l.id}`), 'failed');
    await settle(c);
    c.checks.request(PROJECT, l.id);
    await settle(c);
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['stopped', 'stopped']);
    expect(item(c, l.id)).toMatchObject({
      status: 'open',
      status_reason: `the checker has no new plan and no verdict for the plan plan:${l.id} (evidence_missing: no attempt is judged yet)`,
    });
    expect(replayJobs(c)).toEqual({ n: 1 });
  });
});
