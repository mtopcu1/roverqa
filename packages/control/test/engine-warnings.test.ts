// Warnings (the engine's app-versus-itself leads) through the API: listed per project, filed (promoted in the engine
// and verified like a suspect) or dismissed, and a dismissal holds when the engine serves the warning again.
import { afterEach, describe, expect, it } from 'vitest';
import { leadFindingId } from '../src/engine/leads.js';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeEngine, rulesetLead, sampleFact, sampleLead } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const PROJECT = 'prj_taskboard';
const base = `/api/v1/projects/${PROJECT}/warnings`;

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

async function setup(o: { enabled?: boolean } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  const clock = new ManualClock('2026-12-01T10:00:00.000Z');
  t = testControl({
    clock,
    config: { engine: { enabled: o.enabled !== false, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } },
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  t.ctl.engineFacts.take(sampleFact({ id: 'afc_lead000001' }));
  engine.raise(sampleLead({ id: 'led_warn0001', fact_id: 'afc_lead000001' }));
  engine.raise(sampleLead({ id: 'led_warn0002', fact_id: 'afc_lead000001', raised_at: '2026-12-01T10:01:00.000Z' }));
  engine.raise(rulesetLead('led_rule0001', 'afc_lead000001'));
  if (o.enabled !== false) await t.ctl.engineLeads.poll();
  return { engine, t, clock };
}

const ids = (body: { items: { lead_id: string }[] }) => body.items.map((w) => w.lead_id);

describe('warnings API', () => {
  it('lists a project’s open warnings with expected, observed, history and frames; suspects are not warnings', async () => {
    const { t } = await setup();
    const r = await t.call('GET', base);
    expect(r.status).toBe(200);
    expect(ids(r.body)).toEqual(['led_warn0001', 'led_warn0002']);
    const w = r.body.items[0];
    expect(w).toMatchObject({ status: 'open', finding_id: null, project_id: PROJECT });
    expect(w.lead.oracle).toMatchObject({ layer: 'app_vs_itself', history: { seen: expect.any(Number) } });
    expect(w.lead.evidence.before.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ids((await t.call('GET', `${base}?status=promoted`)).body)).toEqual([]);
    expect((await t.call('GET', '/api/v1/projects/prj_nope/warnings')).status).toBe(404);
  });

  it('File it promotes the warning in the engine and sends it into verification as a suspect', async () => {
    const { engine, t } = await setup();
    const r = await t.call('POST', `${base}/led_warn0001/actions`, { action: 'file' });
    expect(r.status).toBe(200);
    const findingId = leadFindingId({ id: 'led_warn0001', project_id: PROJECT });
    expect(r.body).toMatchObject({ lead_id: 'led_warn0001', status: 'promoted', finding_id: findingId });
    expect(r.body.lead.status).toBe('promoted');
    expect(engine.paths()).toContain('POST /leads/led_warn0001/promote');
    const f = t.ctl.findings.get(findingId);
    expect(f.status).not.toBe('rejected_at_gate');
    expect(f.gate?.symptom?.explanation).toContain('the app did otherwise');
    expect(ids((await t.call('GET', base)).body)).toEqual(['led_warn0002']);
    expect(ids((await t.call('GET', `${base}?status=promoted`)).body)).toEqual(['led_warn0001']);
    // Filing again changes nothing; the next poll keeps it a suspect.
    expect((await t.call('POST', `${base}/led_warn0001/actions`, { action: 'file' })).body.status).toBe('promoted');
    await t.ctl.engineLeads.poll();
    expect(t.ctl.engineLeads.get('led_warn0001')).toMatchObject({ status: 'suspect', finding_id: findingId });
  });

  it('Dismiss hides a warning and keeps it dismissed when the engine serves it again; filing it later still works', async () => {
    const { engine, t } = await setup();
    const r = await t.call('POST', `${base}/led_warn0002/actions`, { action: 'dismiss' });
    expect(r.body).toMatchObject({ status: 'dismissed', finding_id: null });
    engine.raise(sampleLead({ id: 'led_warn0002', fact_id: 'afc_lead000001', raised_at: '2026-12-01T10:01:00.000Z' }));
    await t.ctl.engineLeads.poll();
    expect(ids((await t.call('GET', base)).body)).toEqual(['led_warn0001']);
    expect(ids((await t.call('GET', `${base}?status=dismissed`)).body)).toEqual(['led_warn0002']);
    expect((await t.call('POST', `${base}/led_warn0002/actions`, { action: 'file' })).body.status).toBe('promoted');
    expect((await t.call('POST', `${base}/led_warn0002/actions`, { action: 'dismiss' })).status).toBe(409);
  });

  it('Dismiss tells the engine, so it never verifies the warning; dismissing again sends nothing more', async () => {
    const { engine, t } = await setup();
    const r = await t.call('POST', `${base}/led_warn0001/actions`, { action: 'dismiss' });
    expect(r.status).toBe(200);
    expect(r.body.dismissal).toMatchObject({ state: 'sent', attempts: 1, error: null });
    expect(engine.paths().filter((p) => p.endsWith('/dismiss'))).toEqual(['POST /leads/led_warn0001/dismiss']);
    expect(engine.leads.get(PROJECT)!.at(-1)).toMatchObject({ id: 'led_warn0001', status: 'dismissed' });
    await t.ctl.engineLeads.poll();
    expect((await t.call('POST', `${base}/led_warn0001/actions`, { action: 'dismiss' })).body.dismissal.state).toBe('sent');
    expect(engine.paths().filter((p) => p.endsWith('/dismiss'))).toHaveLength(1);
    // Filed after all: the dismissal no longer holds, and there is nothing left to tell.
    engine.raise(sampleLead({ id: 'led_warn0001', fact_id: 'afc_lead000001' }));
    const filed = await t.call('POST', `${base}/led_warn0001/actions`, { action: 'file' });
    expect(filed.body).toMatchObject({ status: 'promoted', dismissal: null });
  });

  it('a dismissal the engine did not take is shown with its error and tried again, backing off, until it is sent', async () => {
    const { engine, t, clock } = await setup();
    engine.failOn = /dismiss$/;
    engine.failures = ['network', 'network', 'network'];
    const r = await t.call('POST', `${base}/led_warn0002/actions`, { action: 'dismiss' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'dismissed', dismissal: { state: 'failed', attempts: 1 } });
    expect(r.body.dismissal.error).toMatch(/ECONNREFUSED|fetch failed|network/);
    // Shown in the dismissed list with the error; still hidden from the open list.
    const listed = (await t.call('GET', `${base}?status=dismissed`)).body.items[0];
    expect(listed.dismissal).toMatchObject({ state: 'failed', error: r.body.dismissal.error });
    expect(ids((await t.call('GET', base)).body)).toEqual(['led_warn0001']);
    // Too soon: not tried again.
    const calls = () => engine.paths().filter((p) => p.endsWith('/dismiss')).length;
    const before = calls();
    await t.ctl.engineLeads.poll();
    expect(calls()).toBe(before);
    // Once the wait is over, the next poll sends it.
    clock.advance(11_000);
    const polled = await t.ctl.engineLeads.poll();
    expect(polled.dismissals_sent).toBe(1);
    expect(t.ctl.engineLeads.get('led_warn0002')?.dismissal).toMatchObject({ state: 'sent', attempts: 2, error: null });
  });

  it('an engine without warning_dismiss keeps the dismissal pending with the reason, and gets it once it takes them', async () => {
    const { engine, t } = await setup();
    engine.capabilities = engine.capabilities.filter((c) => c !== 'warning_dismiss');
    engine.agreed = null;
    await t.ctl.engineLeads.poll();
    const r = await t.call('POST', `${base}/led_warn0002/actions`, { action: 'dismiss' });
    expect(r.body).toMatchObject({ status: 'dismissed', dismissal: { state: 'pending', attempts: 0 } });
    expect(r.body.dismissal.error).toContain('no warning_dismiss capability');
    expect(engine.paths().some((p) => p.endsWith('/dismiss'))).toBe(false);
    // The engine is upgraded (it restarts, so control says hello again) and now takes dismissals.
    engine.capabilities.push('warning_dismiss');
    engine.agreed = null;
    await t.ctl.engineLeads.poll();
    await t.ctl.engineLeads.poll();
    expect(t.ctl.engineLeads.get('led_warn0002')?.dismissal).toMatchObject({ state: 'sent', error: null });
    expect(engine.paths()).toContain('POST /leads/led_warn0002/dismiss');
  });

  it('only warnings of this project can be filed or dismissed', async () => {
    const { t } = await setup();
    expect((await t.call('POST', `${base}/led_rule0001/actions`, { action: 'dismiss' })).status).toBe(404);
    expect((await t.call('POST', `${base}/led_nope/actions`, { action: 'file' })).status).toBe(404);
    expect((await t.call('POST', `${base}/led_warn0001/actions`, { action: 'nope' })).status).toBe(400);
  });

  it('filing fails plainly when the engine is unreachable, and the warning stays open', async () => {
    const { engine, t } = await setup();
    engine.failOn = /promote$/;
    engine.failures = ['network', 'network', 'network'];
    const r = await t.call('POST', `${base}/led_warn0001/actions`, { action: 'file' });
    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/the engine could not promote the warning/);
    expect(ids((await t.call('GET', base)).body)).toEqual(['led_warn0001', 'led_warn0002']);
  });
});
