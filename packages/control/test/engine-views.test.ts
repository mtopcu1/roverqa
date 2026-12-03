// The dashboard's engine views: what a session's acts did, a screen's elements and its revisits. Control proxies the
// engine's view routes only while it offers them, and a screen's views only for a screen of a snapshot the engine sent;
// otherwise a list answers empty and says why.
import type { ActEffect, ElementDetail, MapSnapshotV2, Revisit, RevisitSummary } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { all, one } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';

const PROJECT = 'prj_taskboard';
const VIEWS = ['effects', 'elements', 'revisits'];
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };
/** The engine's screens, as its snapshot names them. */
const LIST = 'scr_viewlist01';
const FORM = 'scr_viewform01';
const MAP = {
  screens: [
    { id: LIST, name: 'Task list', states: [{ id: 'st:list' }] },
    { id: FORM, name: 'New task', states: [{ id: 'st:form' }] },
  ],
  edges: [{ from: 'st:list', to: 'st:form', via: { kind: 'press' } }],
  start: { known: true, value: LIST, confidence: 1, source: 'map' },
} as unknown as MapSnapshotV2;

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

async function setup(o: { enabled?: boolean; capabilities?: (caps: string[]) => string[] } = {}) {
  const records = new FakeRecordEngine();
  const engine = records.v1;
  records.maps.set(PROJECT, MAP);
  engine.capabilities = o.capabilities ? o.capabilities(engine.capabilities) : [...engine.capabilities, ...VIEWS];
  t = testControl({
    clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    config: o.enabled === false ? undefined : recordEngineConfig(records),
    env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => records.fetch(String(url), init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  const { ctl } = t;
  if (o.enabled !== false) {
    // A run the engine checks: its snapshot is what names the engine's screens.
    expect((await t.call('POST', `/api/v1/projects/${PROJECT}/runs`, FLEET)).body.checker).toBe('engine');
    await ctl.engineMap.syncSnapshots();
    engine.requests.length = 0;
  }
  const session = one<{ id: string }>(ctl.db, 'SELECT id FROM sessions ORDER BY id LIMIT 1')!.id;
  return { engine, t, session };
}

const image = { sha256: 'b'.repeat(64), mime: 'image/png', width: 1280, height: 720, masked: true } as const;
const rect = { left: 40, top: 200, width: 600, height: 44 };
const confidence = { score: 0.92, reason_code: 'identity_match:0.92' };

const effect = (seq: number): ActEffect => ({
  input_id: `inp_view000${seq}` as ActEffect['input_id'],
  step_id: null,
  seq,
  summary: `Act ${seq} removed a row`,
  outcome: 'local',
  settle: 'settled',
  confidence,
  lead_ids: seq === 2 ? ['led_view1'] : [],
  before: image,
  after: image,
  regions: [{ kind: 'removed', frame: 'before', rect, label: "row 'Buy milk'", element_id: 'el_row1' }],
  records: [{ kind: 'element_removed', summary: "Row 'Buy milk' removed", element_id: 'el_row1' }],
  timings: { acted_at: '2026-12-01T09:00:00.000Z', first_reaction_at: '2026-12-01T09:00:00.120Z', settled_at: '2026-12-01T09:00:00.400Z' },
  elements: [{ element_id: 'el_del1', label: 'Delete', role: 'target' }],
});

const element = (screenId: string): ElementDetail => ({
  element_id: 'el_del1',
  project_id: PROJECT,
  screen_id: screenId,
  label: 'Delete',
  kind: 'icon',
  image: null,
  identity: [
    { source: 'ocr', value: 'Delete', score: 0.97 },
    { source: 'nesting', value: 'icon in row', score: null },
  ],
  uses: [],
  similar: [],
  patterns: [{ id: 'pat_1', effect: 'removes its row', seen: 12, agreeing: 12 }],
  deviations: [],
});

const visit = (at: string) => ({ at, session_id: null, observation_id: null, image });
const revisit = (screenId: string, id: string, at: string): { summary: RevisitSummary; revisit: Revisit } => ({
  summary: {
    id,
    screen_id: screenId,
    at,
    session_id: null,
    previous_at: '2026-11-30T09:00:00.000Z',
    changes: { new: 0, vanished: 1, changed: 0, unexplained: 0 },
  },
  revisit: {
    id,
    screen_id: screenId,
    last: visit('2026-11-30T09:00:00.000Z'),
    this: visit(at),
    changes: [
      {
        kind: 'vanished',
        element_id: 'el_row1',
        label: "row 'Buy milk'",
        last_rect: rect,
        this_rect: null,
        detail: null,
        explained_by: {
          input_id: 'inp_view0002' as ActEffect['input_id'],
          session_id: null,
          step_id: null,
          acted_at: '2026-11-30T09:30:00.000Z',
          summary: 'Delete on the row',
        },
        confidence,
      },
    ],
  },
});

describe('engine views: session effects', () => {
  it('proxies the engine in seq order, with the project of the session', async () => {
    const { engine, t, session } = await setup();
    engine.effects.set(session, [effect(2), effect(1)]);
    const r = await t.call('GET', `/api/v1/sessions/${session}/effects`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ available: true, unavailable: null });
    expect(r.body.items.map((e: ActEffect) => e.seq)).toEqual([1, 2]);
    expect(r.body.items[1].lead_ids).toEqual(['led_view1']);
    const req = engine.requests.find((x) => x.path.includes('/effects'))!;
    expect(req.path).toContain(`project_id=${PROJECT}`);
  });

  it('answers empty and says why without an engine, or from an engine without the capability', async () => {
    const off = await setup({ enabled: false });
    const r = await off.t.call('GET', `/api/v1/sessions/${off.session}/effects`);
    expect(r.body).toEqual({ available: false, unavailable: 'disabled', items: [] });
    expect(off.engine.requests).toEqual([]);
    off.t.close();
    t = null;

    const older = await setup({ capabilities: (c) => c });
    const r2 = await older.t.call('GET', `/api/v1/sessions/${older.session}/effects`);
    expect(r2.body).toEqual({ available: false, unavailable: 'not_offered', items: [] });
    expect(older.engine.requests.some((x) => x.path.includes('/effects'))).toBe(false);
  });

  it('a session that does not exist is a 404; an engine that fails is a 503 naming it', async () => {
    const { engine, t, session } = await setup();
    expect((await t.call('GET', '/api/v1/sessions/ses_missing1/effects')).status).toBe(404);
    engine.failOn = /\/effects/;
    engine.failures = [{ status: 400 }];
    const r = await t.call('GET', `/api/v1/sessions/${session}/effects`);
    expect(r.status).toBe(503);
    expect(r.body.error.message).toMatch(/the engine could not read the session effects/);
  });
});

describe('engine views: a screen’s elements and revisits', () => {
  it('reads the elements of an engine screen and one element', async () => {
    const { engine, t } = await setup();
    const screen = LIST;
    engine.elements.set(screen, [{ element_id: 'el_del1', label: 'Delete', kind: 'icon', rect, uses: 12, deviations: 1 }]);
    engine.elementDetails.set('el_del1', element(screen));
    const list = await t.call('GET', `/api/v1/screens/${screen}/elements`);
    expect(list.body).toMatchObject({ available: true, items: [{ element_id: 'el_del1', uses: 12 }] });
    const one = await t.call('GET', `/api/v1/projects/${PROJECT}/elements/el_del1`);
    expect(one.status).toBe(200);
    expect(one.body.patterns[0]).toMatchObject({ effect: 'removes its row', seen: 12, agreeing: 12 });
    expect((await t.call('GET', `/api/v1/projects/${PROJECT}/elements/el_none`)).status).toBe(404);
  });

  it('an element of another project is not found', async () => {
    const { engine, t } = await setup();
    const screen = LIST;
    engine.elementDetails.set('el_del1', { ...element(screen), project_id: 'prj_other1' });
    expect((await t.call('GET', `/api/v1/projects/${PROJECT}/elements/el_del1`)).status).toBe(404);
  });

  it('lists revisits newest first and reads one; a revisit of another screen is not found', async () => {
    const { engine, t } = await setup();
    const [a, b] = [{ id: LIST }, { id: FORM }];
    engine.revisits.set(a.id, [revisit(a.id, 'rv_old', '2026-12-01T08:00:00.000Z'), revisit(a.id, 'rv_new', '2026-12-01T09:00:00.000Z')]);
    const list = await t.call('GET', `/api/v1/screens/${a.id}/revisits`);
    expect(list.body.items.map((r: RevisitSummary) => r.id)).toEqual(['rv_new', 'rv_old']);
    const one = await t.call('GET', `/api/v1/screens/${a.id}/revisits/rv_new`);
    expect(one.body.changes[0].explained_by.summary).toBe('Delete on the row');
    engine.revisits.set(b.id, [{ ...revisit(b.id, 'rv_x', '2026-12-01T09:00:00.000Z') }]);
    engine.revisits.get(b.id)![0]!.revisit.screen_id = a.id;
    expect((await t.call('GET', `/api/v1/screens/${b.id}/revisits/rv_x`)).status).toBe(404);
  });

  it('a screen of control’s own map, in no snapshot of the engine, has empty views and the engine is not asked', async () => {
    const { engine, t } = await setup();
    const own = all<{ id: string }>(t.ctl.db, 'SELECT id FROM screens WHERE project_id = ? LIMIT 1', PROJECT)[0]!.id;
    const r = await t.call('GET', `/api/v1/screens/${own}/elements`);
    expect(r.body).toEqual({ available: false, unavailable: 'not_offered', items: [] });
    expect((await t.call('GET', `/api/v1/screens/${own}/revisits`)).body.available).toBe(false);
    expect((await t.call('GET', '/api/v1/screens/scr_missing1/elements')).status).toBe(404);
    expect((await t.call('GET', `/api/v1/screens/${own}/revisits/rv_1`)).status).toBe(404);
    expect(engine.requests.some((x) => /elements|revisits/.test(x.path))).toBe(false);
  });

  it('an unknown engine screen is a 404', async () => {
    const { t } = await setup();
    expect((await t.call('GET', '/api/v1/screens/scr_missing1/elements')).status).toBe(404);
    expect((await t.call('GET', '/api/v1/screens/scr_missing1/revisits')).status).toBe(404);
  });
});
