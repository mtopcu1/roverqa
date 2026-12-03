// What control stored before leads were kept as sent stays readable (decision 5): a lead of before is shown in the
// list of leads in the shape of today, read only, and the report of a finding verified before is shown as a verdict.
// Nothing acts on either.
import { FindingVerification, SentLeads } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { KEPT_FROM_BEFORE } from '../src/engine/stored-before.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const P = 'prj_taskboard';
const AT = '2026-11-30T09:00:00.000Z';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

async function setup() {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
  return t;
}

/** A lead as it was stored before: the fields the reader shows, and some it does not. */
const leadJson = (id: string, oracle: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  id,
  fact_id: 'afc_run1a1x012',
  kind: 'suspect',
  action: { kind: 'click', element: { element_id: 'el-delete', match_score: 0.9 } },
  before: { screen_id: 'scr_tasks', screen_name: 'Tasks', conditions: [] },
  expected: { effect: 'the counter goes down by one' },
  observed: { effect: 'the counter stayed at 7', measurement: { metric: 'count_delta', value: 0 } },
  confidence: { score: 0.8, reason_code: 'consistent_history' },
  oracle,
  ...over,
});

function storeLead(id: string, json: unknown, o: { status?: string; finding?: string | null; note?: string | null } = {}) {
  t!.ctl.db
    .prepare(
      `INSERT INTO engine_leads (lead_id, project_id, status, finding_id, lead_json, raised_at, pulled_at, updated_at, note, group_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      P,
      o.status ?? 'new',
      o.finding ?? null,
      typeof json === 'string' ? json : JSON.stringify(json),
      AT,
      AT,
      AT,
      o.note ?? null,
      null,
    );
}

function storeReport(findingId: string, report: unknown) {
  t!.ctl.db
    .prepare(
      `INSERT INTO engine_verifications (finding_id, project_id, state, plan_id, plan_json, report_json, error, created_at, updated_at)
       VALUES (?, ?, 'reported', 'plan-1', NULL, ?, NULL, ?, ?)`,
    )
    .run(findingId, P, report === null ? null : JSON.stringify(report), AT, AT);
}

const attempt = (index: number, outcome: string, over: Record<string, unknown> = {}) => ({
  job_id: 'job_before1',
  index,
  outcome,
  strategy_kind: 'full_path',
  ...over,
});

const leads = async () => SentLeads.parse((await t!.call('GET', `/api/v1/projects/${P}/leads`)).body).leads;
const verification = async (id: string) => FindingVerification.parse((await t!.call('GET', `/api/v1/findings/${id}/verification`)).body);

describe('leads stored before', () => {
  it('a lead of before shows in the list of leads in the shape of today, read only and closed', async () => {
    await setup();
    storeLead('led_rule0001', leadJson('led_rule0001', { layer: 'ruleset', rule_id: 'r-count', limit: { value: 1, unit: null } }));
    const [one] = await leads();
    expect(one).toMatchObject({
      lead_id: 'led_rule0001',
      status: 'closed',
      status_reason: KEPT_FROM_BEFORE,
      read_only: true,
      finding_id: null,
      gate: { held: false },
      lead: {
        oracle: 'rule',
        expectation: { id: 'r-count', text: 'the counter goes down by one' },
        observed: { text: 'the counter stayed at 7' },
        defect_key: { class: 'count_delta', anchor: { type: 'element', value: 'el-delete' }, screen_id: 'scr_tasks' },
        trigger: { input_id: 'inp_run1a1x012' },
        confidence: 0.8,
      },
    });
  });

  it('a lead compared with the history of the app was a warning: held unless it has a finding; a dismissed one stays dismissed', async () => {
    await setup();
    const history = { layer: 'app_vs_itself', match_level: 'same_element_same_state', history: { seen: 9, agreeing: 9 } };
    storeLead('led_warn0001', leadJson('led_warn0001', history), { status: 'dismissed', note: 'not a bug' });
    storeLead('led_warn0002', leadJson('led_warn0002', history), { status: 'promoted', finding: 'fnd_tb0001' });
    const [held, sent] = await leads();
    expect(held).toMatchObject({ status: 'dismissed', status_reason: 'not a bug', gate: { held: true }, lead: { oracle: 'history' } });
    expect(sent).toMatchObject({ status: 'closed', finding_id: 'fnd_tb0001', gate: { held: false, reason: null } });
  });

  it('a row that does not hold a lead is left out, and the rest are still listed', async () => {
    await setup();
    storeLead('led_bad00001', 'not json');
    storeLead('led_bad00002', { id: 'led_bad00002' });
    storeLead(
      'led_rule0001',
      leadJson('led_rule0001', { layer: 'intuition', question: 'Is the counter unchanged?' }, { fact_id: undefined }),
    );
    const all = await leads();
    expect(all.map((l) => l.lead_id)).toEqual(['led_rule0001']);
    // No act was named: the input id is a placeholder, and a judgement without a rule is shown with the rules.
    expect(all[0]!.lead).toMatchObject({ oracle: 'rule', trigger: { input_id: 'inp_0000' } });
  });

  it('nobody checks or dismisses a lead of before: 409, and nothing changes', async () => {
    await setup();
    storeLead('led_rule0001', leadJson('led_rule0001', { layer: 'ruleset', rule_id: 'r-count' }));
    for (const action of ['check', 'dismiss']) {
      const r = await t!.call('POST', `/api/v1/projects/${P}/leads/actions`, { action, lead_ids: ['led_rule0001'] });
      expect(r.status).toBe(409);
    }
    expect((await leads())[0]).toMatchObject({ status: 'closed', read_only: true });
  });
});

describe('the verification of a finding verified before', () => {
  it('a stored report shows as one judged check with the verdict of today, read only', async () => {
    await setup();
    storeLead('led_rule0001', leadJson('led_rule0001', { layer: 'ruleset', rule_id: 'r-count' }), { finding: 'fnd_tb0001' });
    storeReport('fnd_tb0001', {
      verdict: 'flaky',
      attempts: [
        attempt(0, 'reproduced'),
        attempt(1, 'not_reproduced'),
        attempt(2, 'inconclusive', { reason_code: 'path_broken', reason: 'left the path' }),
      ],
    });
    const v = await verification('fnd_tb0001');
    expect(v).toMatchObject({ finding_id: 'fnd_tb0001', read_only: true });
    expect(v.checks).toHaveLength(1);
    expect(v.checks[0]).toMatchObject({
      lead_id: 'led_rule0001',
      state: 'judged',
      strategies: ['full_path'],
      verdict: { verdict: { type: 'flaky' } },
    });
    expect(v.checks[0]!.verdict!.attempts.map((a) => a.judgement.result)).toEqual(['violated', 'clear', 'unknown']);
    expect(v.checks[0]!.verdict!.attempts[2]!.judgement).toMatchObject({ reason: 'diverged' });
    // The lead of that finding carries the same verdict in the list.
    expect((await leads())[0]).toMatchObject({ finding_id: 'fnd_tb0001', verdict: { type: 'flaky' } });
  });

  it('a verdict its stored attempts do not carry, or one of no kind of today, is shown as could not check', async () => {
    await setup();
    storeReport('fnd_tb0001', { verdict: 'reproduced', attempts: [] });
    storeReport('fnd_tb0002', { verdict: 'unsupported', reason_code: 'app_unavailable', reason: 'the app was down', attempts: [] });
    const bare = (await verification('fnd_tb0001')).checks[0]!;
    // A finding of an agent had no lead: its check is named after the finding.
    expect(bare).toMatchObject({
      lead_id: 'before:fnd_tb0001',
      verdict: { verdict: { type: 'could_not_check', reason: { reason: 'evidence_missing' } } },
    });
    const other = (await verification('fnd_tb0002')).checks[0]!;
    expect(other.verdict).toMatchObject({ verdict: { type: 'could_not_check', reason: { reason: 'app_unhealthy' } } });
  });

  it('a verification that never reported is one stopped check; a finding with nothing stored has no checks', async () => {
    await setup();
    storeReport('fnd_tb0001', null);
    expect((await verification('fnd_tb0001')).checks).toMatchObject([{ state: 'stopped', verdict: null, strategies: [] }]);
    expect(await verification('fnd_tb0002')).toEqual({ finding_id: 'fnd_tb0002', checks: [], read_only: false });
  });
});
