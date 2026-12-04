// A lead the checker cannot check ends "could not check" with the reason (W01). The engine answers the plan request
// of such a lead with 409 and the reason in the error's details. That is an answer, not an outage: the check ends
// with the verdict `could_not_check` carrying the reason, once, and the lead is not asked about again by itself. An
// engine that is broken or gone (5xx, timeout, bad token) is an outage: the check waits, as before.

import { infraUnknown, UNKNOWN_REASONS, type UnknownReason } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { engineUnknown } from '../src/checker/engine.js';
import { EngineCallError } from '../src/engine/client.js';
import type { SentLeads } from '../src/engine/leads.js';
import { type LeadChecks, leadChecks } from '../src/engine/verification.js';
import { appPerAgent, serverControl } from './helpers/control.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { lead, plan } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };

type Srv = Awaited<ReturnType<typeof serverControl>>;
let srv: Srv | null = null;
afterEach(async () => {
  await srv?.cleanup();
  srv = null;
});

/** A running control with one engine run in the project. */
async function running(engine: FakeRecordEngine) {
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
  const sent = s.control.sentLeads;
  const checks = leadChecks(s.control.checkerHost);
  if (!sent || !checks) throw new Error('control wired no leads as sent');
  return { s, ctl: s.control, sent, checks, store: s.control.store.leads };
}

/** Reads the leads once and lets every open check take one step: one pass of control. */
async function onePass(c: { sent: SentLeads; checks: LeadChecks }): Promise<void> {
  await c.sent.sync();
  await c.checks.advance();
}

const verifyCalls = (engine: FakeRecordEngine) => engine.calls.filter((call) => call.startsWith('POST /leads/'));

/** A lead that passed the gate, served by the engine. */
function serve(engine: FakeRecordEngine, id: string) {
  const l = lead({ id, key: `k:${id}` });
  engine.leads.set(PROJECT, [...(engine.leads.get(PROJECT) ?? []), l]);
  return l;
}

describe('a lead the checker cannot check ends could not check with the reason', () => {
  it('the engine refuses the plan request with a reason: the check ends could not check in one pass and is not asked again', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, 'lead:unverifiable');
    engine.refusals.set(l.id, { reason: 'evidence_missing', detail: 'the lead has no input to replay' });
    await onePass(c);

    // Within one pass: judged, with the verdict as the refusal said it, and the lead open again with the reason.
    const [check, ...more] = c.store.checksOf(PROJECT, l.id);
    expect(more).toEqual([]);
    expect(check).toMatchObject({ state: 'judged', waiting: null });
    expect(check?.verdict).toMatchObject({
      lead_id: l.id,
      verdict: { type: 'could_not_check', reason: { known: false, reason: 'evidence_missing' } },
      attempts: [],
    });
    expect(check?.verdict?.verdict.type === 'could_not_check' && check.verdict.verdict.reason.detail).toMatch(
      /the lead has no input to replay/,
    );
    const stored = c.ctl.db.prepare('SELECT verdict FROM lead_checks WHERE id = ?').get(check?.id ?? '') as { verdict: string | null };
    expect(stored.verdict).toBe('could_not_check');
    expect(c.store.get(PROJECT, l.id)).toMatchObject({ status: 'open', status_reason: expect.stringContaining('evidence_missing') });
    expect(verifyCalls(engine)).toEqual([`POST /leads/${encodeURIComponent(l.id)}/verify`]);
    // Nothing was replayed for it, and the engine was not called a second time on later passes.
    expect(c.store.plansOf(check?.id ?? '')).toEqual([]);
    expect(c.ctl.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get()).toEqual({ n: 0 });
    for (let i = 0; i < 5; i++) await onePass(c);
    expect(verifyCalls(engine)).toHaveLength(1);
    expect(c.store.checksOf(PROJECT, l.id)).toHaveLength(1);
    // The engine answered: the run page does not say "waiting for the engine".
    expect(c.sent.waiting(PROJECT)).toEqual([]);
  });

  it('a person can ask again after a refusal: a second check, and the plan the engine has now is replayed', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = serve(engine, 'lead:later');
    engine.refusals.set(l.id, { reason: 'not_applicable' });
    await onePass(c);
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['judged']);
    engine.refusals.delete(l.id);
    engine.plans.set(l.id, plan({ plan_id: 'plan:later', lead_id: l.id }));
    c.checks.request(PROJECT, l.id);
    await onePass(c);
    expect(c.store.checksOf(PROJECT, l.id).map((check) => check.state)).toEqual(['judged', 'running']);
    expect(c.store.plan(PROJECT, 'plan:later')?.job_id).toBeTruthy();
  });

  it('an engine that answers 503 is an outage: the check waits with the reason and asks again on every pass', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const l = lead({ id: 'lead:outage', key: 'k:outage' });
    engine.plans.set(l.id, plan({ plan_id: 'plan:outage', lead_id: l.id }));
    // Stored as a page is stored, with its check still to come; the engine breaks before the first pass.
    c.store.put(l, { project_id: PROJECT, checker: 'engine', run_id: null, job_id: null }, '2026-12-01T10:00:00.000Z');
    engine.failWith = 503;
    for (let i = 0; i < 4; i++) await c.checks.advance();
    const [check] = c.store.checksOf(PROJECT, l.id);
    expect(check).toMatchObject({
      state: 'requested',
      verdict: null,
      waiting: { known: false, reason: 'infra', infra: { service: 'engine', kind: 'outage' } },
    });
    expect(verifyCalls(engine)).toHaveLength(4);
    expect(c.store.get(PROJECT, l.id)?.status).toBe('checking');
    // Back: the plan is replayed, as if nothing had happened.
    engine.failWith = null;
    await c.checks.advance();
    expect(c.store.check(check?.id ?? '')).toMatchObject({ state: 'running', waiting: null });
    expect(c.store.plan(PROJECT, 'plan:outage')?.job_id).toBeTruthy();
  });
});

describe('the mapping of an engine answer to an unknown holds for every refusal reason', () => {
  const refusal = (details: unknown) =>
    new EngineCallError('conflict', 'POST /leads/x/verify: conflict: cannot be verified', 409, null, details);

  it.each(UNKNOWN_REASONS.filter((r): r is Exclude<UnknownReason, 'infra'> => r !== 'infra'))(
    'a 409 with the reason %s is that reason, as sent, with the message as its detail',
    (reason) => {
      expect(engineUnknown(refusal({ reason, detail: 'as the engine said' }))).toEqual({
        known: false,
        reason,
        detail: 'as the engine said',
      });
      expect(engineUnknown(refusal({ reason }))).toMatchObject({
        known: false,
        reason,
        detail: expect.stringContaining('cannot be verified'),
      });
    },
  );

  it('a 409 whose reason is infra, with the service named, is that infra unknown: the engine itself waits on something', () => {
    expect(engineUnknown(refusal({ reason: 'infra', infra: { service: 'judge', kind: 'budget' } }))).toEqual({
      known: false,
      reason: 'infra',
      infra: { service: 'judge', kind: 'budget' },
      detail: expect.stringContaining('cannot be verified'),
    });
  });

  it('a 409 without a readable reason is still an answer: not applicable, with the message', () => {
    for (const details of [undefined, null, 'nope', { reason: 'made_up' }, { reason: 'infra' }]) {
      expect(engineUnknown(refusal(details))).toEqual({
        known: false,
        reason: 'not_applicable',
        detail: expect.stringContaining('cannot be verified'),
      });
    }
  });

  it('404 stays "the engine does not hold this", and the outages stay outages', () => {
    expect(engineUnknown(new EngineCallError('not_found', 'no such lead', 404))).toEqual({
      known: false,
      reason: 'not_applicable',
      detail: 'no such lead',
    });
    const infra = (e: EngineCallError) => engineUnknown(e).infra;
    expect(infra(new EngineCallError('timeout', 't'))).toEqual({ service: 'engine', kind: 'timeout' });
    expect(infra(new EngineCallError('unauthorized', 'a', 401))).toEqual({ service: 'engine', kind: 'auth' });
    expect(infra(new EngineCallError('unavailable', 'u', 503))).toEqual({ service: 'engine', kind: 'outage' });
    expect(infra(new EngineCallError('internal', 'i', 500))).toEqual({ service: 'engine', kind: 'outage' });
    expect(infra(new EngineCallError('network', 'n'))).toEqual({ service: 'engine', kind: 'outage' });
    expect(engineUnknown(new Error('boom'))).toEqual(infraUnknown({ service: 'engine', kind: 'outage' }, 'boom'));
  });
});
