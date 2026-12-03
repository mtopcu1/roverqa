// A project's ruleset through the API (Settings → Ruleset): the engine's shipped rules with their switch and stats,
// the project's own rules and the intuition judge, saved in control and sent to the engine, retried when the engine
// didn't take them, and a rule tried on the last run.
import { RulesetSettings } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { RETRY_MS } from '../src/engine/ruleset.js';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { engineFixture, FakeEngine } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const PROJECT = 'prj_taskboard';
const base = `/api/v1/projects/${PROJECT}/ruleset`;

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
  return { engine, t, clock };
}

const sample = () => RulesetSettings.parse(engineFixture('ruleset-settings'));
const choices = (over: Record<string, unknown> = {}) => {
  const { project_id: _p, version: _v, updated_at: _u, ...c } = sample();
  return { ...c, ...over };
};

describe('ruleset API', () => {
  it('lists the shipped rules in group order with their default switch; nothing saved yet', async () => {
    const { t } = await setup();
    const r = await t.call('GET', base);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 0, updated_at: null, shipped_error: null, user_rules: [], can_test: true });
    expect(r.body.intuition).toEqual({ enabled: false, app_behaviour: '' });
    expect(r.body.sync.state).toBe('synced');
    const groups = r.body.shipped.map((s: { group: string }) => s.group);
    expect(groups).toEqual(['screen', 'screen', 'layout', 'layout', 'timing', 'consistency', 'action_pairs']);
    const cutOff = r.body.shipped.find((s: { id: string }) => s.id === 'l-cut-off');
    expect(cutOff).toMatchObject({ enabled: false, stats: { hits: 0, false_alarm_rate: null, noisy: false } });
    expect((await t.call('GET', '/api/v1/projects/prj_nope/ruleset')).status).toBe(404);
  });

  it('a save stores the whole set with the next version and sends it to the engine', async () => {
    const { engine, t } = await setup();
    const r = await t.call('PUT', base, { base_version: 0, ...choices() });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 1, sync: { state: 'synced', engine_version: 1, error: null } });
    expect(r.body.user_rules.map((u: { rule: { id: string } }) => u.rule.id)).toEqual([
      'u-checkout-fast',
      'u-no-undefined',
      'u-five-columns',
    ]);
    const byId = Object.fromEntries(r.body.shipped.map((s: { id: string; enabled: boolean }) => [s.id, s.enabled]));
    expect(byId).toMatchObject({ 'l-overlap': false, 'l-cut-off': true, 'r-count': true });
    const held = engine.rulesets.get(PROJECT)!;
    expect(held).toMatchObject({ version: 1, disabled_rules: ['l-overlap'], intuition: { enabled: true } });
    expect(engine.paths()).toContain('PUT /ruleset/settings');
    // Read back the same.
    expect((await t.call('GET', base)).body.version).toBe(1);
  });

  it('a save over an older version is refused, so two editors do not undo each other', async () => {
    const { t } = await setup();
    expect((await t.call('PUT', base, { base_version: 0, ...choices() })).status).toBe(200);
    const stale = await t.call('PUT', base, { base_version: 0, ...choices({ disabled_rules: [] }) });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toContain('reload');
    expect((await t.call('GET', base)).body.shipped.find((s: { id: string }) => s.id === 'l-overlap').enabled).toBe(false);
  });

  it('refuses a rule without the limit its check needs, and an id used twice', async () => {
    const { t } = await setup();
    const [first] = choices().user_rules;
    const noLimit = await t.call('PUT', base, { base_version: 0, ...choices({ user_rules: [{ ...first, limit: null }] }) });
    expect(noLimit.status).toBe(400);
    const twice = await t.call('PUT', base, { base_version: 0, ...choices({ user_rules: [first, first] }) });
    expect(twice.status).toBe(400);
  });

  it('a send that fails is kept with its error and tried again after the wait', async () => {
    const { engine, t, clock } = await setup();
    await t.ctl.rulesets.sync(); // hello
    engine.failOn = /^\/ruleset\/settings$/;
    engine.failures = [{ status: 400, code: 'bad_request' }];
    const r = await t.call('PUT', base, { base_version: 0, ...choices() });
    expect(r.status).toBe(200);
    expect(r.body.sync).toMatchObject({ state: 'failed', attempts: 1, engine_version: null });
    expect(r.body.sync.error).toContain('bad_request');
    expect(await t.ctl.rulesets.sync()).toBe(0); // still waiting
    clock.advance(RETRY_MS);
    expect(await t.ctl.rulesets.sync()).toBe(1);
    expect((await t.call('GET', base)).body.sync).toMatchObject({ state: 'synced', engine_version: 1, error: null });
  });

  it('an engine without the ruleset capability keeps the settings pending with the reason, and gets them once it offers it', async () => {
    const { engine, t, clock } = await setup();
    engine.capabilities = engine.capabilities.filter((c) => c !== 'ruleset');
    const r = await t.call('PUT', base, { base_version: 0, ...choices() });
    expect(r.body.sync.state).toBe('pending');
    expect(r.body.sync.error).toContain('no ruleset capability');
    expect(r.body).toMatchObject({ shipped: [], can_test: false });
    expect(r.body.shipped_error).toContain('no ruleset capability');
    expect(engine.rulesets.size).toBe(0);
    engine.capabilities.push('ruleset');
    clock.advance(10 * 60_000); // the hello is renewed
    await t.ctl.rulesets.sync();
    expect(engine.rulesets.get(PROJECT)?.version).toBe(1);
  });

  it('another engine build gets the settings again', async () => {
    const { engine, t } = await setup();
    await t.call('PUT', base, { base_version: 0, ...choices() });
    engine.rulesets.clear();
    engine.engineVersion = 'fake-2.0.0';
    engine.restart();
    // The next call to the engine (here its rule list) finds the restart and agrees again with the new build.
    await t.ctl.engine.shippedRules(PROJECT);
    expect(t.ctl.engine.agreed?.engine_version).toBe('fake-2.0.0');
    await t.ctl.rulesets.sync();
    expect(engine.rulesets.get(PROJECT)?.version).toBe(1);
  });

  it('with the engine off the settings are kept for when it is on', async () => {
    const { engine, t } = await setup({ enabled: false });
    const r = await t.call('PUT', base, { base_version: 0, ...choices() });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ version: 1, shipped: [], can_test: false, sync: { state: 'no_engine' } });
    expect(r.body.shipped_error).toContain('No engine is enabled');
    expect(engine.requests).toEqual([]);
  });

  it("per-rule stats count the rule's leads stored before, confirmed and false alarms; noisy at half false alarms or more", async () => {
    const { t } = await setup();
    const findings = t.ctl.db.prepare('SELECT id FROM findings WHERE project_id = ? ORDER BY id LIMIT 3').all(PROJECT) as { id: string }[];
    const at = '2026-11-30T09:00:00.000Z';
    const lead = t.ctl.db.prepare(
      `INSERT INTO engine_leads (lead_id, project_id, status, finding_id, lead_json, raised_at, pulled_at, updated_at)
       VALUES (?, ?, 'at_verification', ?, ?, ?, ?, ?)`,
    );
    const stored = (id: string, rule: string, status: string | null, n: number) => {
      const finding = status ? findings[n]!.id : null;
      lead.run(id, PROJECT, finding, JSON.stringify({ oracle: { layer: 'ruleset', rule_id: rule } }), at, at, at);
      if (finding) t.ctl.db.prepare('UPDATE findings SET status = ? WHERE id = ?').run(status, finding);
    };
    stored('led_rule0001', 'r-count', 'confirmed', 0);
    stored('led_rule0002', 'r-count', 'not_reproduced', 1);
    stored('led_rule0003', 'r-count', 'rejected', 2);
    stored('led_rule0004', 'r-count', null, 0);
    stored('led_user0001', 'u-no-undefined', null, 0);
    await t.call('PUT', base, { base_version: 0, ...choices() });
    const r = (await t.call('GET', base)).body;
    const count = r.shipped.find((s: { id: string }) => s.id === 'r-count');
    expect(count.stats).toEqual({ hits: 4, confirmed: 1, false_alarms: 2, false_alarm_rate: 2 / 3, noisy: true });
    const own = r.user_rules.find((u: { rule: { id: string } }) => u.rule.id === 'u-no-undefined');
    expect(own.stats).toMatchObject({ hits: 1, confirmed: 0, false_alarms: 0, noisy: false });
  });

  it('Test on last run sends the rule with the sessions of the last run that had any', async () => {
    const { engine, t } = await setup();
    const rule = choices().user_rules[1];
    const r = await t.call('POST', `${base}/test`, { rule });
    expect(r.status).toBe(200);
    expect(r.body.run_id).toMatch(/^run_/);
    expect(r.body.result).toMatchObject({ checked: 42, hits: 2 });
    const sent = engine.requests.find((q) => q.path === '/ruleset/test')!.body as { rule: { id: string }; session_ids: string[] };
    expect(sent.rule.id).toBe('u-no-undefined');
    expect(sent.session_ids.length).toBeGreaterThan(0);
    // Nothing was saved.
    expect((await t.call('GET', base)).body.version).toBe(0);
  });

  it('Test on last run answers 503 with the reason when the engine cannot try it', async () => {
    const { engine, t } = await setup();
    const rule = choices().user_rules[0];
    engine.failOn = /^\/ruleset\/test$/;
    engine.failures = [{ status: 503 }, { status: 503 }, { status: 503 }];
    const r = await t.call('POST', `${base}/test`, { rule });
    expect(r.status).toBe(503);
    expect(r.body.error.message).toContain('could not try the rule');
    const off = await setup({ enabled: false });
    expect((await off.t.call('POST', `${base}/test`, { rule })).status).toBe(503);
  });
});
