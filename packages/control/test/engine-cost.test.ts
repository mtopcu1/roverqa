// The Overview's Engine cost card through the API: API spend, brain tokens and perception CPU time per confirmed bug,
// and the leads per layer, over the last days. The leads counted are the ones stored before leads were kept as sent.
import { afterEach, describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeEngine } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const PROJECT = 'prj_taskboard';
const url = (days = 7) => `/api/v1/projects/${PROJECT}/engine-cost?days=${days}`;

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

async function setup(o: { engine?: boolean; usage?: boolean } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  if (o.usage !== false) engine.capabilities = [...engine.capabilities, 'usage'];
  engine.usage.set(PROJECT, { cpu_ms: 90_000, frames: 300 });
  t = testControl({
    clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    config: { engine: { enabled: o.engine !== false, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } },
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (u, init) => engine.fetch(u, init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  const db = t.ctl.db;
  db.prepare('DELETE FROM usage_records').run();
  db.prepare('DELETE FROM finding_events').run();
  const usage = db.prepare(
    `INSERT INTO usage_records (id, project_id, at, source, purpose, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, image_count, duration_ms, cost_usd)
     VALUES (?, ?, ?, ?, 'locate', 'test-model', ?, ?, 0, 0, 1, 900, ?)`,
  );
  usage.run('usg_v1', PROJECT, '2026-11-30T10:00:00.000Z', 'vision', 1000, 100, 0.25);
  usage.run('usg_v2', PROJECT, '2026-11-29T10:00:00.000Z', 'embedder', 10, 0, 0.05);
  usage.run('usg_v3', PROJECT, '2026-11-29T10:00:00.000Z', 'vision', 10, 0, null); // a local model: no price
  usage.run('usg_old', PROJECT, '2026-11-01T10:00:00.000Z', 'vision', 10, 0, 9); // before the window
  usage.run('usg_b1', PROJECT, '2026-11-30T11:00:00.000Z', 'brain', 4000, 500, null);
  const findings = db.prepare('SELECT id FROM findings WHERE project_id = ? ORDER BY id LIMIT 3').all(PROJECT) as { id: string }[];
  const ev = db.prepare(
    "INSERT INTO finding_events (finding_id, at, from_status, to_status, actor, note) VALUES (?, ?, 'reproduced', 'confirmed', 'agent', NULL)",
  );
  ev.run(findings[0]?.id, '2026-11-30T09:00:00.000Z');
  ev.run(findings[0]?.id, '2026-11-30T12:00:00.000Z'); // confirmed again: counts once
  ev.run(findings[1]?.id, '2026-11-28T09:00:00.000Z');
  ev.run(findings[2]?.id, '2026-11-01T09:00:00.000Z'); // first confirmed before the window
  const lead = db.prepare(
    `INSERT INTO engine_leads (lead_id, project_id, status, finding_id, lead_json, raised_at, pulled_at, updated_at)
     VALUES (?, ?, 'new', NULL, ?, ?, ?, ?)`,
  );
  const stored = (id: string, layer: string, at: string) => lead.run(id, PROJECT, JSON.stringify({ oracle: { layer } }), at, at, at);
  stored('led_warn0001', 'app_vs_itself', '2026-11-30T09:00:00.000Z');
  stored('led_rule0001', 'ruleset', '2026-11-30T09:02:00.000Z');
  stored('led_rule0002', 'ruleset', '2026-11-30T09:04:00.000Z');
  stored('led_rule0000', 'ruleset', '2026-11-01T09:00:00.000Z'); // before the window
  return { engine, t };
}

describe('engine cost', () => {
  it('spend, tokens and CPU time per confirmed bug, and leads per layer, over the window', async () => {
    const { engine, t } = await setup();
    const r = await t.call('GET', url());
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      from: '2026-11-24T10:00:00.000Z',
      to: '2026-12-01T10:00:00.000Z',
      confirmed_bugs: 2,
      api: { calls: 2, per_confirmed_usd: expect.closeTo(0.15, 6) },
      brain: { tokens: 4500, per_confirmed_tokens: 2250 },
      perception: { cpu_ms: 90_000, per_confirmed_ms: 45_000 },
      perception_reason: null,
      leads_by_layer: { ruleset: 2, app_vs_itself: 1, intuition: 0 },
    });
    expect(r.body.api.cost_usd).toBeCloseTo(0.3, 6);
    expect(engine.usageCalls).toEqual([{ project_id: PROJECT, from: '2026-11-24T10:00:00.000Z', to: '2026-12-01T10:00:00.000Z' }]);
  });

  it('nothing confirmed: totals without per-bug values; a 1-day window', async () => {
    const { t } = await setup();
    const r = await t.call('GET', url(1));
    expect(r.body).toMatchObject({
      confirmed_bugs: 0,
      api: { calls: 1, cost_usd: 0.25, per_confirmed_usd: null },
      brain: { tokens: 4500, per_confirmed_tokens: null },
      perception: { per_confirmed_ms: null },
    });
  });

  it('says why there is no CPU time: an engine without usage, or the engine off', async () => {
    const { t: a } = await setup({ usage: false });
    expect((await a.call('GET', url())).body).toMatchObject({
      perception: null,
      perception_reason: expect.stringContaining('usage capability'),
    });
    a.close();
    const { t: b } = await setup({ engine: false });
    expect((await b.call('GET', url())).body).toMatchObject({
      perception: null,
      perception_reason: 'The engine is off: nothing ran perception.',
    });
  });

  it('404 for an unknown project; days outside 1 to 90 is a 400', async () => {
    const { t } = await setup();
    expect((await t.call('GET', '/api/v1/projects/prj_nope/engine-cost')).status).toBe(404);
    expect((await t.call('GET', url(0))).status).toBe(400);
    expect((await t.call('GET', url(91))).status).toBe(400);
  });
});
