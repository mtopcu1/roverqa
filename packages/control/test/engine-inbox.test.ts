// The Leads inbox through the API: every layer's leads grouped by what they are about, filtered by status and layer,
// sorted, sent to verification or dismissed; and the sidebar's counts (new leads, open findings).

import { groupLeads, sortLeadGroups } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { inboxStatus } from '../src/engine/inbox.js';
import { leadFindingId } from '../src/engine/leads.js';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeEngine, rulesetLead, sampleFact, sampleLead } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const PROJECT = 'prj_taskboard';
const base = `/api/v1/projects/${PROJECT}/leads`;

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

const intuitionLead = (id: string, raised_at: string) =>
  sampleLead({ id, fact_id: 'afc_lead000001', kind: 'suspect', raised_at, oracle: { layer: 'intuition', question: 'Is the list empty?' } });

async function setup(o: { cap?: number } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  const clock = new ManualClock('2026-12-01T10:00:00.000Z');
  t = testControl({
    clock,
    config: { engine: { enabled: true, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } },
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  if (o.cap !== undefined) t.ctl.store.putProject({ ...t.ctl.store.project(PROJECT), engine_lead_suspects_per_screen: o.cap });
  t.ctl.engineFacts.take(sampleFact({ id: 'afc_lead000001' }));
  // Two warnings about the same thing (one group), a ruleset suspect and an intuition suspect.
  engine.raise(sampleLead({ id: 'led_warn0001', fact_id: 'afc_lead000001', raised_at: '2026-12-01T09:00:00.000Z' }));
  engine.raise(sampleLead({ id: 'led_warn0002', fact_id: 'afc_lead000001', raised_at: '2026-12-01T09:05:00.000Z' }));
  engine.raise(rulesetLead('led_rule0001', 'afc_lead000001', { raised_at: '2026-12-01T09:02:00.000Z', severity: 'S1' }));
  engine.raise(intuitionLead('led_intu0001', '2026-12-01T09:03:00.000Z'));
  await t.ctl.engineLeads.poll();
  // The test control's pipeline may decide a suspect at once: hold them in verification.
  for (const id of ['led_rule0001', 'led_intu0001'])
    t.ctl.db.prepare("UPDATE findings SET status = 'repro_queued' WHERE id = ?").run(leadFindingId({ id, project_id: PROJECT }));
  return { engine, t };
}

/** Sent to verification: at verification, or decided at once by the test control's pipeline. */
const VERIFIED = ['at_verification', 'confirmed'];
const keys = (body: { groups: { items: { lead_id: string }[] }[] }) => body.groups.map((g) => g.items.map((i) => i.lead_id));

describe('Leads inbox API', () => {
  it('groups the same warning seen twice into one row with two observations, newest first', async () => {
    const { t } = await setup();
    const r = await t.call('GET', base);
    expect(r.status).toBe(200);
    expect(keys(r.body)).toEqual([['led_warn0002', 'led_warn0001']]);
    expect(r.body.groups[0]).toMatchObject({
      layer: 'app_vs_itself',
      status: 'new',
      observations: 2,
      first_raised_at: '2026-12-01T09:00:00.000Z',
      last_raised_at: '2026-12-01T09:05:00.000Z',
    });
    // The suspects went to verification on their own.
    expect(r.body.counts.status).toEqual({ new: 1, at_verification: 2, confirmed: 0, not_confirmed: 0, dismissed: 0 });
    expect(r.body.counts.layer).toEqual({ ruleset: 0, app_vs_itself: 1, intuition: 0 });
    expect(r.body.disable_rule).toMatchObject({ available: false, reason: expect.stringContaining('ruleset setting') });
    expect((await t.call('GET', '/api/v1/projects/prj_nope/leads')).status).toBe(404);
  });

  it('filters by status and layer, with each chip count under the other filter; sorts by severity', async () => {
    const { t } = await setup();
    const at = await t.call('GET', `${base}?status=at_verification`);
    expect(keys(at.body)).toEqual([['led_intu0001'], ['led_rule0001']]);
    expect(at.body.counts.layer).toEqual({ ruleset: 1, app_vs_itself: 0, intuition: 1 });
    const bySeverity = await t.call('GET', `${base}?status=at_verification&sort=severity`);
    expect(keys(bySeverity.body)).toEqual([['led_rule0001'], ['led_intu0001']]);
    const rules = await t.call('GET', `${base}?status=at_verification&layer=ruleset`);
    expect(keys(rules.body)).toEqual([['led_rule0001']]);
    expect(rules.body.counts.status).toMatchObject({ new: 0, at_verification: 1 });
    expect(rules.body.groups[0].items[0].finding_id).toBe(leadFindingId({ id: 'led_rule0001', project_id: PROJECT }));
    expect((await t.call('GET', `${base}?status=open`)).status).toBe(400);
  });

  it('a finding’s outcome moves its lead: confirmed, or not confirmed', async () => {
    const { t } = await setup();
    const rule = leadFindingId({ id: 'led_rule0001', project_id: PROJECT });
    const intu = leadFindingId({ id: 'led_intu0001', project_id: PROJECT });
    t.ctl.db.prepare("UPDATE findings SET status = 'confirmed' WHERE id = ?").run(rule);
    t.ctl.db.prepare("UPDATE findings SET status = 'rejected' WHERE id = ?").run(intu);
    expect(keys((await t.call('GET', `${base}?status=confirmed`)).body)).toEqual([['led_rule0001']]);
    const not = await t.call('GET', `${base}?status=not_confirmed`);
    expect(keys(not.body)).toEqual([['led_intu0001']]);
    expect(not.body.groups[0].items[0].finding_status).toBe('rejected');
  });

  it('Send to verification promotes a warning; Dismiss dismisses every observation of a group and tells the engine', async () => {
    const { engine, t } = await setup();
    const sent = await t.call('POST', `${base}/actions`, { action: 'promote', lead_ids: ['led_warn0002'] });
    expect(sent.status).toBe(200);
    expect(sent.body.items[0]).toMatchObject({ lead_id: 'led_warn0002', finding_id: expect.stringMatching(/^fnd_/) });
    expect(VERIFIED).toContain(sent.body.items[0].status);
    expect(engine.paths()).toContain('POST /leads/led_warn0002/promote');
    const gone = await t.call('POST', `${base}/actions`, { action: 'dismiss', lead_ids: ['led_warn0001'] });
    expect(gone.body.items[0]).toMatchObject({ status: 'dismissed', dismissal: { state: 'sent' } });
    expect(keys((await t.call('GET', `${base}?status=dismissed`)).body)).toEqual([['led_warn0001']]);
    // A lead at verification can't be dismissed: its finding decides.
    expect((await t.call('POST', `${base}/actions`, { action: 'dismiss', lead_ids: ['led_rule0001'] })).status).toBe(409);
    expect((await t.call('POST', `${base}/actions`, { action: 'dismiss', lead_ids: ['led_nope'] })).status).toBe(404);
    expect((await t.call('POST', `${base}/actions`, { action: 'dismiss', lead_ids: [] })).status).toBe(400);
  });

  it('a lead held back by the cap is new; sending it verifies it anyway, dismissing it keeps it out', async () => {
    const { t } = await setup({ cap: 0 });
    const fresh = await t.call('GET', base);
    expect(fresh.body.counts.status).toMatchObject({ new: 3, at_verification: 0 });
    const capped = fresh.body.groups.find((g: { layer: string }) => g.layer === 'ruleset');
    expect(capped.items[0].note).toContain('engine_lead_suspects_per_screen');
    const sent = await t.call('POST', `${base}/actions`, { action: 'promote', lead_ids: ['led_rule0001'] });
    expect(sent.body.items[0]).toMatchObject({ finding_id: expect.stringMatching(/^fnd_/) });
    expect(VERIFIED).toContain(sent.body.items[0].status);
    const gone = await t.call('POST', `${base}/actions`, { action: 'dismiss', lead_ids: ['led_intu0001'] });
    expect(gone.body.items[0]).toMatchObject({ status: 'dismissed', dismissal: null });
    await t.ctl.engineLeads.poll();
    expect(t.ctl.engineLeads.get('led_intu0001')?.status).toBe('dismissed');
    // Dismissed by a user, sent later: verified anyway.
    const back = await t.call('POST', `${base}/actions`, { action: 'promote', lead_ids: ['led_intu0001'] });
    expect(VERIFIED).toContain(back.body.items[0].status);
  });

  it('a sighting (the same rule on the same screen again) joins its group’s row, where the group’s finding is', async () => {
    const { engine, t } = await setup();
    engine.raise(rulesetLead('led_rule0002', 'afc_lead000001', { raised_at: '2026-12-01T09:30:00.000Z', severity: 'S1' }));
    await t.ctl.engineLeads.poll();
    const sighting = t.ctl.db
      .prepare('SELECT status, duplicate_of FROM findings WHERE id = ?')
      .get(leadFindingId({ id: 'led_rule0002', project_id: PROJECT }));
    expect(sighting).toMatchObject({ status: 'duplicate', duplicate_of: leadFindingId({ id: 'led_rule0001', project_id: PROJECT }) });
    const at = await t.call('GET', `${base}?status=at_verification&layer=ruleset`);
    expect(keys(at.body)).toEqual([['led_rule0002', 'led_rule0001']]);
    expect(at.body.groups[0].items[0]).toMatchObject({ status: 'at_verification', finding_status: 'repro_queued' });
    expect(at.body.counts.status.confirmed).toBe(0);
  });

  it('nav counts: new lead groups across layers, and findings being verified or confirmed', async () => {
    const { t } = await setup();
    const r = await t.call('GET', `/api/v1/projects/${PROJECT}/nav-counts`);
    expect(r.status).toBe(200);
    const open = t.ctl.db
      .prepare(
        "SELECT COUNT(*) AS n FROM findings WHERE project_id = ? AND status IN ('suspect','unconfirmed','flaky','not_reproduced','inconclusive','repro_queued','repro_running','reproduced','confirmed')",
      )
      .get(PROJECT) as { n: number };
    expect(r.body).toEqual({ leads_new: 1, findings_open: open.n });
    expect(open.n).toBeGreaterThanOrEqual(2);
  });
});

describe('inbox helpers', () => {
  it('maps every stored status, and a finding’s status, to where the lead is', () => {
    expect(inboxStatus({ status: 'warning' }, null)).toBe('new');
    expect(inboxStatus({ status: 'capped' }, null)).toBe('new');
    expect(inboxStatus({ status: 'unmapped' }, null)).toBe('at_verification');
    expect(inboxStatus({ status: 'dismissed' }, null)).toBe('dismissed');
    expect(inboxStatus({ status: 'suspect' }, 'repro_running')).toBe('at_verification');
    expect(inboxStatus({ status: 'suspect' }, 'filed')).toBe('confirmed');
    expect(inboxStatus({ status: 'suspect' }, 'duplicate')).toBe('confirmed');
    expect(inboxStatus({ status: 'suspect' }, 'known_limit')).toBe('not_confirmed');
  });

  it('a group takes its most severe observation; unjudged groups sort last', () => {
    const item = (id: string, severity: 'S1' | 'S3' | null, raised_at: string, metric = 'response_ms') => {
      const lead = sampleLead({ id, severity, raised_at });
      return {
        lead_id: id,
        project_id: PROJECT,
        status: 'new' as const,
        finding_id: null,
        finding_status: null,
        note: null,
        pulled_at: raised_at,
        dismissal: null,
        lead: { ...lead, observed: { ...lead.observed, measurement: { ...lead.observed.measurement, metric } } },
      };
    };
    const groups = groupLeads([
      item('led_a', 'S3', '2026-12-01T09:00:00.000Z'),
      item('led_b', 'S1', '2026-12-01T08:00:00.000Z'),
      item('led_c', null, '2026-12-01T10:00:00.000Z', 'other_metric'),
    ]);
    expect(groups.map((g) => [g.observations, g.severity])).toEqual([
      [2, 'S1'],
      [1, null],
    ]);
    expect(sortLeadGroups(groups, 'newest').map((g) => g.items[0]?.lead_id)).toEqual(['led_c', 'led_a']);
    expect(sortLeadGroups(groups, 'severity').map((g) => g.items[0]?.lead_id)).toEqual(['led_a', 'led_c']);
  });
});
