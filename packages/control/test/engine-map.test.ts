// The map from the engine: with engine.enabled every map read is the engine's map (GET /map/snapshot), identify goes
// to the engine (POST /map/observations), steering comes from its feed (POST /map/steering), control's own ids resolve
// to the engine's, and map edits and boot upgrades are off. With the engine off nothing changes.
import type { EngineSteerItem, ScreenObservation, Transition } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { HELLO_REFRESH_MS } from '../src/engine/client.js';
import { seedFixtures } from '../src/seed.js';
import { all, observationFromRow, one, type RowOf } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeEngine } from './helpers/fake-engine.js';

const ENGINE_URL = 'http://engine.test:8700';
const engineConfig = { engine: { enabled: true, url: ENGINE_URL, token_ref: 'env:ROVERQA_ENGINE_TOKEN' } };
const PROJECT = 'prj_taskboard';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

async function setup(o: { enabled?: boolean } = {}) {
  const engine = new FakeEngine(ENGINE_URL);
  t = testControl({
    clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    config: o.enabled === false ? undefined : engineConfig,
    env: { ROVERQA_ENGINE_TOKEN: engine.token },
    fetch: (url, init) => engine.fetch(url, init ?? {}),
  });
  await seedFixtures(t.ctl, fixtures());
  return { engine, ctl: t.ctl };
}

/** Syncs until every stored observation went to the engine and the maps were read again. */
async function synced(ctl: NonNullable<typeof t>['ctl']) {
  for (let i = 0; i < 100 && ctl.engineMap.store.pending() > 0; i++) await ctl.engineMap.sync();
  for (const { id } of all<{ id: string }>(ctl.db, 'SELECT id FROM projects')) await ctl.engineMap.store.refresh(id);
}

const ownScreens = (ctl: NonNullable<typeof t>['ctl']) =>
  all<{ id: string }>(ctl.db, 'SELECT id FROM screens WHERE project_id = ? ORDER BY id', PROJECT).map((r) => r.id);

const transition = (from: string, to: string, action: string, over: Partial<Transition> = {}): Transition => ({
  id: `trn_${from.slice(4, 12)}${to.slice(4, 12)}`,
  project_id: PROJECT,
  from_screen_id: from,
  to_screen_id: to,
  action,
  action_kind: 'tap',
  replay: [{ aiTap: action }],
  traversals: 3,
  outcome_count: 1,
  nondeterministic: false,
  first_step_id: 'stp_run1a1x001',
  last_step_id: 'stp_run1a1x002',
  last_seen_at: '2026-12-01T09:00:00.000Z',
  derivation_id: 'drv_engine1',
  ...over,
});

type Ctl = ReturnType<typeof testControl>['ctl'];
type MapScreen = { id: string; name: string };

/** A steering feed item for an element of screen `s` in `area`. */
const steerItem = (s: MapScreen, key: string, area: string, score: number, why = 'never pressed'): EngineSteerItem => ({
  target: {
    target_id: `${s.id}#${key}`,
    screen_id: s.id,
    screen_name: s.name,
    area,
    kind: 'element',
    element: { label: key, type: 'button', region: null },
    region_band: null,
    score,
    reason: why,
    random: false,
    // biome-ignore lint/suspicious/noThenProperty: lab field (a pair debt's follow-up); replaced by the rebuild's Target contract
    then: null,
  },
  source: 'untried',
  rule_id: null,
  element_id: null,
  fact_id: null,
  why,
});

/** Make the jobs discovery jobs with this randomness. */
const discovery = (ctl: Ctl, jobIds: string[], randomness: number) => {
  for (const id of jobIds)
    ctl.db
      .prepare('UPDATE jobs SET mode_json = ? WHERE id = ?')
      .run(JSON.stringify({ kind: 'discovery', end: { kind: 'duration', minutes: 30 }, randomness }), id);
};

describe('engine map: off', () => {
  it('serves control’s own map and never calls the engine', async () => {
    const { ctl, engine } = await setup({ enabled: false });
    expect(ctl.mapProvider).toBe(ctl.engineMap);
    expect(
      ctl.mapProvider
        .screens(PROJECT)
        .map((s) => s.id)
        .sort(),
    ).toEqual(ownScreens(ctl));
    expect(ctl.mapProvider.snapshot(PROJECT).transitions.length).toBeGreaterThan(0);
    expect(ctl.mapProvider.snapshot(PROJECT).derived_by).toBe('control');
    await ctl.engineMap.sync();
    expect(engine.requests).toEqual([]);
  });
});

describe('engine map: an engine without the map capability (an older one)', () => {
  it('control keeps its own map and never calls the map routes', async () => {
    const { ctl, engine } = await setup();
    engine.capabilities = ['action_facts', 'leads', 'verify_plans', 'verify_reports'];
    for (let i = 0; i < 3; i++) await ctl.engineMap.sync();
    expect(ctl.engine.agreed?.capabilities).not.toContain('map');
    expect(ctl.engineMap.on).toBe(false);
    expect(
      ctl.mapProvider
        .screens(PROJECT)
        .map((s) => s.id)
        .sort(),
    ).toEqual(ownScreens(ctl));
    expect(engine.paths().filter((p) => p.includes('/map/'))).toEqual([]);
    // One hello, answered from the agreed contract after that.
    expect(engine.paths().filter((p) => p === 'POST /hello')).toHaveLength(1);
  });

  it('switches to the engine’s map once a renewed hello lists the map, without a restart', async () => {
    const { ctl, engine } = await setup();
    engine.capabilities = ['action_facts', 'leads', 'verify_plans', 'verify_reports'];
    await ctl.engineMap.sync();
    expect(ctl.engineMap.on).toBe(false);
    engine.capabilities = ['action_facts', 'leads', 'verify_plans', 'verify_reports', 'map'];
    (ctl.clock as ManualClock).advance(HELLO_REFRESH_MS);
    await ctl.engineMap.sync();
    expect(ctl.engineMap.on).toBe(true);
    expect(engine.paths().filter((p) => p === 'POST /hello')).toHaveLength(2);
  });
});

describe('engine map: on', () => {
  it('sends stored observations to the engine, then every map read is the engine’s map', async () => {
    const { ctl, engine } = await setup();
    const total = one<{ n: number }>(ctl.db, 'SELECT COUNT(*) AS n FROM observations')!.n;
    expect(ctl.engineMap.store.pending()).toBe(total);
    await synced(ctl);
    expect(ctl.engineMap.store.pending()).toBe(0);
    expect(engine.identified.size).toBe(total);
    const theirs = engine
      .map(PROJECT)
      .screens.map((s) => s.id)
      .sort();
    expect(theirs.length).toBeGreaterThan(0);
    expect(
      ctl.mapProvider
        .screens(PROJECT)
        .map((s) => s.id)
        .sort(),
    ).toEqual(theirs);
    const snap = ctl.mapProvider.snapshot(PROJECT);
    expect(snap.screens.map((s) => s.id).sort()).toEqual(theirs);
    expect(snap.map_version).toBe(engine.map(PROJECT).map_version);
    expect(snap.open_uncertain_pairs).toBe(0);
    // The dashboard hides Re-run matching for it.
    expect(snap.derived_by).toBe('engine');
    expect(ctl.mapProvider.version(PROJECT)).toBe(snap.map_version);
  });

  it('a screen’s detail and the observation list read control’s raw observations under the engine’s screens', async () => {
    const { ctl } = await setup();
    await synced(ctl);
    const s = ctl.mapProvider.screens(PROJECT)[0]!;
    const d = ctl.mapProvider.screen(s.id);
    expect(d.screen.id).toBe(s.id);
    expect(d.observations.length).toBeGreaterThan(0);
    expect(d.observations.every((o) => o.member?.screen_id === s.id)).toBe(true);
    const page = ctl.mapProvider.observations(PROJECT, { screen_id: s.id }, { offset: 0, limit: 500 });
    expect(page.total).toBe(d.observations.length);
    expect(() => ctl.mapProvider.screen(ownScreens(ctl)[0]!)).toThrow(/not found/);
  });

  it('control’s own screen ids resolve to the engine screen their observations are on', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const own = ownScreens(ctl)[0]!;
    const obs = one<{ observation_id: string }>(ctl.db, 'SELECT observation_id FROM screen_members WHERE screen_id = ? LIMIT 1', own)!;
    const theirs = engine.identified.get(obs.observation_id)!;
    expect(ctl.mapProvider.resolveScreenId(own)).toBe(theirs);
    expect(ctl.mapProvider.resolveScreenId(theirs)).toBe(theirs);
    expect(ctl.mapProvider.resolveScreenId('scr_neverexisted1')).toBeNull();
    expect(ctl.mapProvider.screensById([theirs, own]).has(theirs)).toBe(true);
  });

  it('identify goes to the engine and keeps the raw observation; the answer carries the engine’s screen id', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const row = one<RowOf<'observations'>>(ctl.db, 'SELECT rowid AS rowid, * FROM observations ORDER BY rowid LIMIT 1')!;
    const obs: ScreenObservation = { ...observationFromRow(row), id: 'obs_engineident1' };
    const r = await ctl.mapProvider.identify(obs, null);
    expect(r.outcome).toBe('matched');
    expect(r.screen?.screen_id).toBe(engine.identified.get(row.id));
    expect(ctl.engineMap.store.screenOfObservation(obs.id)).toBe(r.screen?.screen_id);
    expect(one(ctl.db, 'SELECT 1 FROM observations WHERE id = ?', obs.id)).toBeTruthy();
  });

  it('an engine that does not answer makes identify fail with the cause', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const row = one<RowOf<'observations'>>(ctl.db, 'SELECT rowid AS rowid, * FROM observations ORDER BY rowid LIMIT 1')!;
    engine.failOn = /^\/map\//;
    engine.failures = ['network', 'network', 'network'];
    await expect(ctl.mapProvider.identify({ ...observationFromRow(row), id: 'obs_engineident2' })).rejects.toThrow(
      /the engine could not identify the screen: .*ECONNREFUSED/,
    );
  });

  it('routes run over the engine’s transitions, avoid an edge that broke on replay, and start from its start screen', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const [a, b, c] = engine.map(PROJECT).screens.map((s) => s.id);
    const m = engine.map(PROJECT);
    m.start_screen_id = a!;
    m.transitions = [transition(a!, b!, 'tap "Next"'), transition(b!, c!, 'tap "Open"'), transition(a!, c!, 'tap "Shortcut"')];
    await ctl.engineMap.store.refresh(PROJECT);
    expect(ctl.mapProvider.startScreen(PROJECT)).toBe(a);
    const direct = ctl.mapProvider.route({ from_screen_id: a!, to_screen_id: c! });
    expect(direct.path.map((p) => p.action)).toEqual(['tap "Shortcut"']);
    ctl.mapProvider.recordEdgeBroken({
      id: 'elo_engine0001',
      project_id: PROJECT,
      job_id: one<{ job_id: string }>(ctl.db, "SELECT job_id FROM sessions WHERE id = 'ses_run1a1'")!.job_id,
      session_id: 'ses_run1a1',
      step_id: 'stp_run1a1x003',
      transition_id: m.transitions[2]!.id,
      expected_screen_id: c!,
      actual_screen_id: a!,
      observation_id: null,
      at: '2026-12-01T10:00:00.000Z',
    });
    const around = ctl.mapProvider.route({ from_screen_id: null, to_screen_id: c! });
    expect(around).toMatchObject({ from_start: true });
    expect(around.path.map((p) => p.action)).toEqual(['tap "Next"', 'tap "Open"']);
    await expect.poll(() => engine.broken.has('elo_engine0001')).toBe(true);
  });

  it('the assignment is the engine’s hottest target; it claims the target on the engine’s screen', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const s = engine.map(PROJECT).screens[0]!;
    const job = one<{ id: string }>(
      ctl.db,
      "SELECT id FROM jobs WHERE project_id = ? AND agent_id IS NOT NULL AND kind != 'repro' LIMIT 1",
      PROJECT,
    )!;
    discovery(ctl, [job.id], 0);
    engine.steer.set(PROJECT, [
      steerItem(s, 'save', s.identity_key.area, 0.9, 'never pressed'),
      steerItem(s, 'cancel', s.identity_key.area, 0.8, 'never pressed either'),
    ]);
    await ctl.engineMap.feed.refresh(PROJECT);
    const a = ctl.mapProvider.assign({ job_id: job.id, screen_id: s.id, executed: null });
    expect(a).toMatchObject({ kind: 'assigned', route_needed: false, free_reason: null });
    expect(a.target?.target_id).toBe(`${s.id}#save`);
    expect(one<{ screen_id: string; area: string }>(ctl.db, 'SELECT screen_id, area FROM claims WHERE id = ?', a.claim_id)).toEqual({
      screen_id: s.id,
      area: s.identity_key.area,
    });
    const next = ctl.mapProvider.skip({
      job_id: job.id,
      pick_id: a.pick_id,
      screen_id: s.id,
      reason: 'Save is disabled until a field changes',
    });
    expect(next.target?.target_id).toBe(`${s.id}#cancel`);
    expect(ctl.mapProvider.brief(job.id).gaps).toEqual([`${s.name}: never pressed`]);
    expect(engine.paths().some((p) => p === 'POST /map/steering')).toBe(true);
  });

  it('per-agent home areas: agents of one run are assigned different hot areas, each keeps its home area while it has heat', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const s = engine.map(PROJECT).screens[0]!;
    const jobs = all<{ id: string }>(ctl.db, "SELECT id FROM jobs WHERE project_id = ? AND kind != 'repro' ORDER BY id LIMIT 2", PROJECT);
    ctl.db.prepare(`UPDATE jobs SET status = 'running' WHERE id IN (?, ?)`).run(jobs[0]!.id, jobs[1]!.id);
    discovery(
      ctl,
      jobs.map((j) => j.id),
      0,
    );
    // Area Tasks is the hottest (1.0 + 0.9), Reports next (0.95).
    engine.steer.set(PROJECT, [steerItem(s, 'a1', 'Tasks', 1), steerItem(s, 'b1', 'Reports', 0.95), steerItem(s, 'a2', 'Tasks', 0.9)]);
    await ctl.engineMap.feed.refresh(PROJECT);
    const assign = (job: string, executed: string | null = null) => ctl.mapProvider.assign({ job_id: job, screen_id: s.id, executed });
    const first = assign(jobs[0]!.id);
    const second = assign(jobs[1]!.id);
    expect([first.target?.area, second.target?.area]).toEqual(['Tasks', 'Reports']);
    // Executed: the next target stays in the home area while it has heat.
    expect(assign(jobs[0]!.id, first.pick_id).target?.target_id).toBe(`${s.id}#a2`);
  });

  it('discovery randomness: about that share of the assignment stream is a random target; randomness 0 never draws one', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const s = engine.map(PROJECT).screens[0]!;
    const jobs = all<{ id: string }>(ctl.db, "SELECT id FROM jobs WHERE project_id = ? AND kind != 'repro' ORDER BY id LIMIT 2", PROJECT);
    engine.steer.set(
      PROJECT,
      Array.from({ length: 200 }, (_, i) => steerItem(s, `t${String(i).padStart(3, '0')}`, 'Tasks', 1 - i / 1000)),
    );
    await ctl.engineMap.feed.refresh(PROJECT);
    const stream = (job: string, n: number) => {
      const kinds: string[] = [];
      let last: string | null = null;
      for (let i = 0; i < n; i++) {
        const a = ctl.mapProvider.assign({ job_id: job, screen_id: s.id, executed: last });
        kinds.push(a.kind);
        last = a.pick_id;
      }
      return kinds;
    };
    discovery(ctl, [jobs[0]!.id], 0.2);
    discovery(ctl, [jobs[1]!.id], 0);
    const drawn = stream(jobs[0]!.id, 100).filter((k) => k === 'random').length;
    expect(drawn).toBeGreaterThanOrEqual(10);
    expect(drawn).toBeLessThanOrEqual(30);
    expect(stream(jobs[1]!.id, 50).every((k) => k === 'assigned')).toBe(true);
  });

  it('without the steering capability, control ranks the engine’s screens itself and never asks for the feed', async () => {
    const { ctl, engine } = await setup();
    engine.capabilities = engine.capabilities.filter((c) => c !== 'steering');
    await synced(ctl);
    expect(ctl.engineMap.on).toBe(true);
    const s = engine.map(PROJECT).screens[0]!;
    const job = one<{ id: string }>(
      ctl.db,
      "SELECT id FROM jobs WHERE project_id = ? AND agent_id IS NOT NULL AND kind != 'repro' LIMIT 1",
      PROJECT,
    )!;
    const a = ctl.mapProvider.assign({ job_id: job.id, screen_id: s.id, executed: null });
    const theirs = new Set(engine.map(PROJECT).screens.map((x) => x.id));
    expect(theirs.has(a.target!.screen_id)).toBe(true);
    ctl.mapProvider.brief(job.id);
    expect(engine.paths().some((p) => p === 'POST /map/steering')).toBe(false);
  });

  it('recall, find screen, vocabulary, coverage and run metrics answer from the engine’s map', async () => {
    const { ctl, engine } = await setup();
    await synced(ctl);
    const names = engine.map(PROJECT).screens.map((s) => s.name);
    const job = one<{ id: string }>(ctl.db, 'SELECT id FROM jobs WHERE project_id = ? LIMIT 1', PROJECT)!.id;
    const recall = ctl.mapProvider.recall({ job_id: job });
    expect(recall.screens.map((s) => s.name).sort()).toEqual([...names].sort());
    const found = await ctl.mapProvider.findScreen(PROJECT, { query: names[0]!, limit: 3 });
    expect(found.matches[0]?.name).toBe(names[0]);
    expect(ctl.mapProvider.vocabulary(job).areas).toEqual([...new Set(engine.map(PROJECT).screens.map((s) => s.identity_key.area))].sort());
    const sessions = all<{ id: string }>(
      ctl.db,
      'SELECT s.id FROM sessions s JOIN jobs j ON j.id = s.job_id WHERE j.project_id = ?',
      PROJECT,
    ).map((r) => r.id);
    const cov = ctl.mapProvider.sessionCoverage(PROJECT, sessions);
    expect(cov.visited).toBe(names.length);
    expect(cov.discovered).toBe(names.length);
    const run = one<{ id: string }>(ctl.db, 'SELECT id FROM runs WHERE project_id = ? LIMIT 1', PROJECT)!;
    expect(ctl.mapProvider.runMetrics(run.id).coverage.screens_known).toBe(names.length);
  });

  it('map edits and the boot upgrades are off while the engine serves the map', async () => {
    const { ctl } = await setup();
    await synced(ctl);
    expect(ctl.mapProvider.corrections(PROJECT)).toEqual([]);
    expect(ctl.mapProvider.uncertainPairs(PROJECT)).toEqual([]);
    await expect(
      ctl.mapProvider.createCorrection(PROJECT, { kind: 'rename', screen_id: 'scr_abcd1', name: 'x' } as never, 'u'),
    ).rejects.toThrow(/map edits are off/);
    await expect(ctl.mapProvider.mergeDuplicates(PROJECT, {})).rejects.toThrow(/map edits are off/);
    const logs: string[] = [];
    await ctl.mapProvider.startupMaintenance((_l, msg) => logs.push(msg));
    expect(logs).toEqual(['map maintenance skipped: the engine serves the map']);
  });
});
