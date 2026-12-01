// Leads come from the engine page by page from a stored cursor: ruleset and intuition suspects become findings through
// the agent's suspect path, app_vs_itself warnings are kept and never verified, and reading a lead again changes
// nothing.
import type { Finding, Lead } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { LEAD_PAGE_SIZE, leadFindingId, leadSuspect } from '../src/engine/leads.js';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeEngine, rulesetLead, sampleFact, sampleLead } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const engineConfig = { engine: { enabled: true, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } };
const PROJECT = 'prj_taskboard';

let t: ReturnType<typeof testControl> | null = null;
let logs: string[] = [];
afterEach(() => {
  t?.close();
  t = null;
});

async function setup(o: { enabled?: boolean } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  logs = [];
  t = testControl({
    log: (_level, msg) => logs.push(msg),
    clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    config: o.enabled === false ? undefined : engineConfig,
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  // The fact every sample lead is about, forwarded by control (so it knows its session and step).
  t.ctl.engineFacts.take(sampleFact({ id: 'afc_lead000001' }));
  return { engine, ctl: t.ctl };
}

type Ctl = Awaited<ReturnType<typeof setup>>['ctl'];

const leadCalls = (engine: FakeEngine) => engine.paths().filter((p) => p.startsWith('GET /leads'));

describe('engine leads: polling', () => {
  it('a ruleset lead becomes a suspect on the fact’s session and step, through the findings flow', async () => {
    const { ctl, engine } = await setup();
    const lead = rulesetLead('led_rule0001', 'afc_lead000001');
    engine.raise(lead);
    const r = await ctl.engineLeads.poll();
    expect(r).toMatchObject({ read: 1, suspects: 1, warnings: 0, unmapped: 0, stopped: null });
    const f = ctl.findings.get(leadFindingId(lead));
    expect(f).toMatchObject({
      project_id: PROJECT,
      reported_session_id: 'ses_run1a1',
      reported_step_id: 'stp_run1a1x006',
      expected: lead.expected.effect,
      severity: 'S3',
    });
    expect(f.status).not.toBe('rejected_at_gate');
    expect(f.gate?.facts).toEqual(['afc_lead000001']);
    expect(f.gate?.symptom?.explanation).toContain('rule r-count');
    expect(ctl.engineLeads.get(lead.id)).toMatchObject({ status: 'suspect', finding_id: f.id });
  });

  it('an app_vs_itself warning is kept, retrievable, and never becomes a finding', async () => {
    const { ctl, engine } = await setup();
    const warning = sampleLead({ id: 'led_warn0001', fact_id: 'afc_lead000001' });
    engine.raise(warning);
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 1, suspects: 0, warnings: 1 });
    expect(ctl.engineLeads.warnings(PROJECT).map((w) => [w.lead.id, w.status, w.finding_id])).toEqual([['led_warn0001', 'warning', null]]);
    expect(() => ctl.findings.get(leadFindingId(warning))).toThrow(/not found/);
  });

  it('a warning the engine later marks promoted goes to verification; a dismissed lead is only kept', async () => {
    const { ctl, engine } = await setup();
    const warning = sampleLead({ id: 'led_warn0002', fact_id: 'afc_lead000001' });
    engine.raise(warning);
    engine.raise(sampleLead({ id: 'led_gone0001', fact_id: 'afc_lead000001', status: 'dismissed' }));
    await ctl.engineLeads.poll();
    expect(ctl.engineLeads.list(PROJECT, 'dismissed').map((l) => l.lead.id)).toEqual(['led_gone0001']);
    engine.raise({ ...warning, status: 'promoted', promoted_at: '2026-12-01T10:05:00.000Z' });
    await ctl.engineLeads.poll();
    expect(ctl.engineLeads.get(warning.id)).toMatchObject({ status: 'suspect', finding_id: leadFindingId(warning) });
    expect(ctl.engineLeads.warnings(PROJECT)).toEqual([]);
  });

  it('reading the same leads again changes nothing: one finding per lead', async () => {
    const { ctl, engine } = await setup();
    engine.raise(rulesetLead('led_rule0002', 'afc_lead000001'));
    await ctl.engineLeads.poll();
    const before = ctl.db.prepare('SELECT COUNT(*) AS n FROM findings').get();
    const events = ctl.db.prepare('SELECT COUNT(*) AS n FROM finding_events').get();
    // A crash before the cursor was saved: the page is read again, and the engine serves the lead once more.
    ctl.db.prepare('DELETE FROM engine_lead_cursors').run();
    engine.raise(rulesetLead('led_rule0002', 'afc_lead000001'));
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 2, suspects: 2 });
    expect(ctl.db.prepare('SELECT COUNT(*) AS n FROM findings').get()).toEqual(before);
    expect(ctl.db.prepare('SELECT COUNT(*) AS n FROM finding_events').get()).toEqual(events);
  });

  it('reads page by page in the engine’s order and keeps the cursor per project', async () => {
    const { ctl, engine } = await setup();
    const n = LEAD_PAGE_SIZE + 20;
    for (let i = 0; i < n; i++) engine.raise(sampleLead({ id: `led_page${String(i).padStart(4, '0')}`, fact_id: 'afc_lead000001' }));
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: n, warnings: n });
    expect(leadCalls(engine)).toEqual([
      `GET /leads?project_id=${PROJECT}&limit=${LEAD_PAGE_SIZE}`,
      `GET /leads?project_id=${PROJECT}&limit=${LEAD_PAGE_SIZE}&cursor=${LEAD_PAGE_SIZE}`,
    ]);
    expect(ctl.engineLeads.cursor(PROJECT)).toBe(String(n));
    expect(ctl.engineLeads.warnings(PROJECT).map((w) => w.lead.id)).toEqual(
      Array.from({ length: n }, (_, i) => `led_page${String(i).padStart(4, '0')}`),
    );
    engine.raise(sampleLead({ id: 'led_late0001', fact_id: 'afc_lead000001' }));
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 1, warnings: 1 });
  });

  it('a lead about a fact control never forwarded is kept as unmapped, and made a suspect once it can be', async () => {
    const { ctl, engine } = await setup();
    const lead = rulesetLead('led_rule0003', 'afc_unknown001');
    engine.raise(lead);
    expect(await ctl.engineLeads.poll()).toMatchObject({ unmapped: 1, suspects: 0 });
    expect(ctl.engineLeads.get(lead.id)).toMatchObject({ status: 'unmapped', note: 'control has no record of fact afc_unknown001' });
    ctl.engineFacts.take(sampleFact({ id: 'afc_unknown001' }));
    expect(await ctl.engineLeads.poll()).toMatchObject({ suspects: 1 });
    expect(ctl.engineLeads.get(lead.id)?.finding_id).toBe(leadFindingId(lead));
  });

  it('an outage stops the poll and keeps the cursor; the next poll goes on', async () => {
    const { ctl, engine } = await setup();
    engine.raise(sampleLead({ id: 'led_warn0003', fact_id: 'afc_lead000001' }));
    await ctl.engine.hello();
    engine.failOn = /^\/leads/;
    engine.failures = [{ status: 503 }, { status: 503 }, { status: 503 }];
    const r = await ctl.engineLeads.poll();
    expect(r.stopped).toMatch(/503|unavailable|internal/);
    expect(ctl.engineLeads.cursor(PROJECT)).toBeNull();
    expect(await ctl.engineLeads.poll()).toMatchObject({ warnings: 1, stopped: null });
  });

  it('nothing is asked while the engine is disabled or offers no leads', async () => {
    const off = await setup({ enabled: false });
    expect(await off.ctl.engineLeads.poll()).toMatchObject({ read: 0, stopped: null });
    expect(off.engine.requests).toEqual([]);
    t?.close();
    const { ctl, engine } = await setup();
    engine.capabilities = ['action_facts'];
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 0, stopped: null });
    expect(leadCalls(engine)).toEqual([]);
  });
});

describe('engine leads: the suspect a lead makes', () => {
  const lead = rulesetLead('led_unit0001', 'afc_unit000001');
  const noStep = () => null;

  it('needs a session: a replay fact makes none', () => {
    expect(leadSuspect(lead, { job_id: 'job_x', session_id: null, step_id: null }, noStep)).toEqual({
      ok: false,
      reason: 'fact afc_unit000001 is from a replay, which has no session',
    });
  });

  it('a fact outside a step reports on the session’s last step', () => {
    const r = leadSuspect(lead, { job_id: 'job_run1a', session_id: 'ses_run1a1', step_id: null }, () => 'stp_last0001');
    expect(r.ok && r.report.step_id).toBe('stp_last0001');
    expect(leadSuspect(lead, { job_id: 'job_run1a', session_id: 'ses_run1a1', step_id: null }, noStep)).toMatchObject({ ok: false });
  });

  it('carries the lead, its frames and the oracle’s verdict as the symptom check', () => {
    const r = leadSuspect(lead, { job_id: 'job_run1a', session_id: 'ses_run1a1', step_id: 'stp_run1a1x006' }, noStep);
    if (!r.ok) throw new Error(r.reason);
    expect(r.report).toMatchObject({
      finding_id: leadFindingId(lead),
      symptom_kind: 'change',
      actual: `${lead.observed.effect} (counter_value: 12)`,
      lead: { id: lead.id },
      gate: { act: null, facts: ['afc_unit000001'], symptom: { answer: 'yes', before_image: lead.evidence.before } },
    });
    expect(r.report.evidence.map((e) => e.caption)).toEqual(['Before the action', 'After the action']);
  });

  it('an intuition lead asks its own question', () => {
    const q = 'Does the counter still show 12 after the delete?';
    const r = leadSuspect(
      { ...lead, kind: undefined, oracle: { layer: 'intuition', question: q } },
      { job_id: 'job_run1a', session_id: 'ses_run1a1', step_id: 'stp_run1a1x006' },
      noStep,
    );
    expect(r.ok && r.report.symptom_check).toBe(q);
  });
});

describe('engine leads: the cap per run and screen', () => {
  // Each lead its own rule, so each is its own lead group (one group makes one finding).
  const onScreen = (id: string, screen: string) =>
    rulesetLead(id, 'afc_lead000001', {
      before: { ...sampleLead().before, screen_id: screen, state_id: null },
      oracle: { layer: 'ruleset', rule_id: `r-${id}`, limit: { value: 1, unit: null } },
      // Worded apart too (digits don't tell symptoms apart), so the findings flow doesn't cluster them either.
      observed: {
        effect: `Symptom ${id.replace(/\d/g, (d) => 'abcdefghij'[Number(d)] ?? '')}`,
        measurement: { metric: 'n', value: null, unit: null },
      },
    });

  it('past Project.engine_lead_suspects_per_screen a lead is kept as capped, not verified; another screen has its own', async () => {
    const { ctl, engine } = await setup();
    ctl.store.putProject({ ...ctl.store.project(PROJECT), engine_lead_suspects_per_screen: 2 });
    for (let i = 1; i <= 4; i++) engine.raise(onScreen(`led_cap000${i}`, 'scr_tasks'));
    engine.raise(onScreen('led_other001', 'scr_board'));
    const r = await ctl.engineLeads.poll();
    expect(r).toMatchObject({ read: 5, suspects: 3, capped: 2, stopped: null });
    expect(ctl.engineLeads.get('led_cap0001')?.status).toBe('suspect');
    expect(ctl.engineLeads.get('led_cap0002')?.status).toBe('suspect');
    expect(ctl.engineLeads.get('led_cap0003')).toMatchObject({ status: 'capped', finding_id: null });
    expect(ctl.engineLeads.get('led_cap0003')?.note).toContain('2 engine leads on this screen in this run');
    expect(ctl.engineLeads.get('led_other001')?.status).toBe('suspect');
    // No finding for a capped lead, so nothing to verify.
    expect(() => ctl.findings.get(leadFindingId(onScreen('led_cap0003', 'scr_tasks')))).toThrow();
    expect(logs.filter((l) => l.startsWith('engine leads capped'))).toHaveLength(1);
    // Served again, a capped lead stays capped, and the suspects stay as they were.
    engine.raise(onScreen('led_cap0004', 'scr_tasks'));
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 1, suspects: 0, capped: 1 });
    expect(ctl.engineLeads.get('led_cap0004')?.status).toBe('capped');
  });

  it('defaults to 5 per run and screen', async () => {
    const { ctl, engine } = await setup();
    expect(ctl.store.project(PROJECT).engine_lead_suspects_per_screen).toBe(5);
    for (let i = 1; i <= 7; i++) engine.raise(onScreen(`led_dflt000${i}`, 'scr_tasks'));
    expect(await ctl.engineLeads.poll()).toMatchObject({ suspects: 5, capped: 2 });
  });

  it('a warning a user files is verified past the cap', async () => {
    const { ctl, engine } = await setup();
    ctl.store.putProject({ ...ctl.store.project(PROJECT), engine_lead_suspects_per_screen: 0 });
    engine.raise(onScreen('led_cap0001', 'scr_tasks'));
    engine.raise(sampleLead({ id: 'led_warn0001', fact_id: 'afc_lead000001' }));
    expect(await ctl.engineLeads.poll()).toMatchObject({ capped: 1, warnings: 1 });
    const filed = await ctl.engineLeads.promote(PROJECT, 'led_warn0001');
    expect(filed.status).toBe('suspect');
    expect(filed.finding_id).not.toBeNull();
  });
});

describe('engine leads: one finding per lead group', () => {
  // The same rule on the same screen about the same measure: the engine raises it again from every fact that shows it.
  const again = (id: string, over: Partial<Lead> = {}) => rulesetLead(id, 'afc_lead000001', over);
  const finding = (ctl: Ctl, leadId: string) => ctl.findings.get(leadFindingId(again(leadId)));

  it('a lead whose group has an open finding is a sighting of it: no finding of its own to verify, no cap', async () => {
    const { ctl, engine } = await setup();
    ctl.store.putProject({ ...ctl.store.project(PROJECT), engine_lead_suspects_per_screen: 1 });
    for (const id of ['led_grp0001', 'led_grp0002', 'led_grp0003']) engine.raise(again(id));
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 3, suspects: 3, capped: 0 });
    const head = finding(ctl, 'led_grp0001');
    expect(head.status).not.toBe('duplicate');
    expect(head.occurrences).toBe(3);
    expect(head.sightings?.map((x) => [x.finding_id, x.rule])).toEqual([
      [head.id, 'first'],
      [finding(ctl, 'led_grp0002').id, 'same_screen_symptom'],
      [finding(ctl, 'led_grp0003').id, 'same_screen_symptom'],
    ]);
    for (const id of ['led_grp0002', 'led_grp0003']) {
      expect(finding(ctl, id)).toMatchObject({ status: 'duplicate', duplicate_of: head.id });
      expect(ctl.engineLeads.get(id)).toMatchObject({ status: 'suspect', finding_id: finding(ctl, id).id });
    }
    // Sightings don't count toward the cap: the next lead group on the screen is the second to verify, past the cap of 1.
    engine.raise(again('led_grp0004', { oracle: { layer: 'ruleset', rule_id: 'r-other', limit: { value: 1, unit: null } } }));
    expect(await ctl.engineLeads.poll()).toMatchObject({ suspects: 0, capped: 1 });
  });

  it('another screen, rule, measure or (for a change) element is another group', async () => {
    const { ctl, engine } = await setup();
    const base = again('led_base0001');
    // Worded apart, so only the lead group could join them.
    const worded = (id: string, over: Partial<Lead>) =>
      again(id, { ...over, observed: { effect: `Symptom ${id}`, measurement: base.observed.measurement, ...over.observed } });
    engine.raise(base);
    engine.raise(worded('led_scr00001', { before: { ...base.before, screen_id: 'scr_board', state_id: null } }));
    engine.raise(worded('led_rule0009', { oracle: { layer: 'ruleset', rule_id: 'r-dates', limit: { value: 1, unit: null } } }));
    engine.raise(
      worded('led_meas0001', { observed: { effect: 'Symptom led_meas0001', measurement: { metric: 'row_count', value: 3, unit: null } } }),
    );
    engine.raise(
      worded('led_elem0001', { action: { ...base.action, element: { element_id: 'el-tasks-row-web7-delete', match_score: 1 } } }),
    );
    expect(await ctl.engineLeads.poll()).toMatchObject({ read: 5, suspects: 5 });
    for (const id of ['led_base0001', 'led_scr00001', 'led_rule0009', 'led_meas0001', 'led_elem0001'])
      expect(finding(ctl, id).status, id).not.toBe('duplicate');
  });

  it('a static lead is grouped without the element acted on: the same rule and measure on the screen is one bug', async () => {
    const { ctl, engine } = await setup();
    const still = (id: string, element: string) => {
      const l = again(id);
      return again(id, {
        evidence: { ...l.evidence, after: null },
        action: { ...l.action, element: { element_id: element, match_score: 1 } },
      });
    };
    engine.raise(still('led_stat0001', 'el-a'));
    engine.raise(still('led_stat0002', 'el-b'));
    await ctl.engineLeads.poll();
    expect(finding(ctl, 'led_stat0002')).toMatchObject({ status: 'duplicate', duplicate_of: finding(ctl, 'led_stat0001').id });
  });

  it('once the group’s finding is closed (rejected), a new lead of the group is a finding of its own', async () => {
    const { ctl, engine } = await setup();
    engine.raise(again('led_shut0001'));
    await ctl.engineLeads.poll();
    ctl.findings.transition(finding(ctl, 'led_shut0001').id, 'rejected', 'user', 'not a bug');
    engine.raise(again('led_shut0002'));
    await ctl.engineLeads.poll();
    expect(finding(ctl, 'led_shut0002').status).not.toBe('duplicate');
  });

  describe('an agent’s suspect and an engine lead on the same screen and symptom', () => {
    const lead = again('led_agnt0001');
    // The agent saw the same thing on its own step: another trigger, a static symptom, its own wording of the effect.
    const agentSuspect = (ctl: Ctl, at: string): Promise<Finding> =>
      ctl.findings.storeSuspect({
        finding_id: 'fnd_agentsus0001',
        project_id: PROJECT,
        job_id: fixtures().steps.find((x) => x.id === 'stp_run1a1x003')?.job_id ?? '',
        session_id: 'ses_run1a1',
        step_id: 'stp_run1a1x003',
        screen_id: lead.before.screen_id,
        title: 'Counter does not drop after delete',
        severity: 'S3',
        expected: lead.expected.effect,
        actual: `${lead.observed.effect}.`,
        reported_steps: 'Deleted a task.',
        symptom_check: 'Does the counter still show 12?',
        evidence: [{ kind: 'step', step_id: 'stp_run1a1x003', caption: 'c' }],
        reported_at: at,
        gate: { act: null, symptom: { question: 'Still 12?', answer: 'yes', explanation: 'yes', image: lead.evidence.before } },
      });

    it('merge when the lead comes second', async () => {
      const { ctl, engine } = await setup();
      // The first poll agrees with the engine (whose map then is the map), as before any lead.
      await ctl.engineLeads.poll();
      const agent = await agentSuspect(ctl, '2026-11-24T10:00:00.000Z');
      engine.raise(lead);
      await ctl.engineLeads.poll();
      expect(ctl.findings.get(leadFindingId(lead))).toMatchObject({ status: 'duplicate', duplicate_of: agent.id });
      expect(ctl.findings.get(agent.id).occurrences).toBe(2);
    });

    it('merge when the agent comes second', async () => {
      const { ctl, engine } = await setup();
      engine.raise(lead);
      await ctl.engineLeads.poll();
      const agent = await agentSuspect(ctl, '2026-11-24T10:10:00.000Z');
      expect(ctl.findings.get(agent.id)).toMatchObject({ status: 'duplicate', duplicate_of: leadFindingId(lead) });
    });
  });
});
