// The map as a snapshot: a run the engine checks uses the engine's map as it was sent. Control shows it and routes
// with it, and builds no map of its own beside it; a built-in run keeps control's own map, as before.
import { type MapSnapshotV2, newRecordId, type Run, type ScreenObservation, type Step, unknown } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { SnapshotMaps, snapshotRoute } from '../src/engine/map-store.js';
import type { MapProvider } from '../src/map/provider.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { assignment, target } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };

/** A small map: a list screen with two states, a form screen, and the way between them. */
const MAP: MapSnapshotV2 = {
  screens: [
    { id: 'scr:list', name: 'Task list', states: [{ id: 'st:list' }, { id: 'st:list-filtered', name: 'filtered' }] },
    { id: 'scr:form', name: 'New task', states: [{ id: 'st:form' }] },
    { id: 'scr:help', name: 'Help', states: [{ id: 'st:help' }] },
  ],
  edges: [
    { from: 'st:list', to: 'st:list-filtered', via: { kind: 'press' } },
    {
      from: 'st:list-filtered',
      to: 'st:form',
      via: { kind: 'press', element: { element_id: { known: true, value: 'el:new', confidence: 1, source: 'map' } } },
    },
    { from: 'st:list', to: 'st:form', via: { kind: 'press' } },
    { from: 'st:form', to: 'st:list', via: { kind: 'press' } },
  ],
  start: { known: true, value: 'scr:list', confidence: 1, source: 'map' },
} as unknown as MapSnapshotV2;

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

/** A control whose own map says every call made to it. The provider under test is the one control wires. */
function setup(engine: FakeRecordEngine | null) {
  const own: string[] = [];
  let ctl: ReturnType<typeof testControl>['ctl'] | null = null;
  const c = testControl({
    clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    ...(engine ? { config: recordEngineConfig(engine), env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token } } : {}),
    fetch: (url, init) => (engine ? engine.fetch(String(url), init ?? {}) : Promise.reject(new TypeError('fetch failed'))),
    mapProvider: ({ fallback }) => {
      const proto = Object.getPrototypeOf(fallback) as object;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn: unknown = Object.getOwnPropertyDescriptor(proto, name)?.value;
        if (name === 'constructor' || typeof fn !== 'function') continue;
        Object.defineProperty(fallback, name, {
          value: (...args: unknown[]) => {
            own.push(name);
            return (fn as (...a: unknown[]) => unknown).apply(fallback, args);
          },
        });
      }
      // Control's map is the provider it builds over this own map; it exists once control is constructed.
      return new Proxy({} as MapProvider, {
        get: (_t, key) => {
          if (!ctl) throw new Error('control is not built yet');
          const v = Reflect.get(ctl.engineMap, key) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(ctl.engineMap) : v;
        },
      });
    },
  });
  t = c;
  ctl = c.ctl;
  return { ...c, own };
}

async function startRun(c: Pick<ReturnType<typeof testControl>, 'call'>): Promise<Run> {
  const res = await c.call('POST', `/api/v1/projects/${PROJECT}/runs`, FLEET);
  expect(res.status).toBe(201);
  return res.body;
}

/** A job of the run with a session, and an observation and a step made in it (the fixture's, moved to this job). */
function work(c: ReturnType<typeof setup>, run: Run) {
  const job = c.ctl.store.jobsOfRun(run.id)[0];
  if (!job) throw new Error('the run has no job');
  const f = fixtures();
  const session = f.sessions[0];
  const observation = f.observations[0];
  const step = f.steps[0];
  if (!session || !observation || !step) throw new Error('the fixtures have no session, observation or step');
  const agent = f.agents.find((a) => a.id === session.agent_id);
  if (agent)
    c.ctl.db
      .prepare('INSERT OR IGNORE INTO agents (id, name, platform, version, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(agent.id, agent.name, agent.platform, agent.version, agent.status, agent.created_at);
  c.ctl.store.putSession({ ...session, id: 'ses_snapshot0001', job_id: job.id });
  const obs: ScreenObservation = { ...observation, id: 'obs_snapshot0001', session_id: 'ses_snapshot0001', project_id: PROJECT };
  const stp: Step = {
    ...step,
    id: 'stp_snapshot0001',
    session_id: 'ses_snapshot0001',
    job_id: job.id,
    run_id: run.id,
    project_id: PROJECT,
  };
  return { job, obs, stp };
}

describe('the map of an engine run is the engine’s snapshot', () => {
  it('on an engine run, control’s own map code is not called for any observation', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    const run = await startRun(c);
    expect(run.checker).toBe('engine');
    const { job, obs, stp } = work(c, run);
    c.own.length = 0;

    const answer = await c.ctl.mapProvider.identify(obs, null);
    await c.ctl.mapProvider.onStep(stp);
    // What the engine path reads of an outcome and of a broken edge is whose job it is.
    c.ctl.mapProvider.recordOutcome({ job_id: job.id, project_id: PROJECT } as never);
    c.ctl.mapProvider.recordEdgeBroken({ job_id: job.id, project_id: PROJECT } as never);
    await c.ctl.engineMap.syncSnapshots();

    expect(c.own).toEqual([]);
    // Control names no screen of its own for it, and stores no observation, screen or transition beside the snapshot.
    expect(answer).toEqual({ outcome: 'new', screen: null, similarity: null, candidates: [], unexpected: false });
    for (const table of ['observations', 'screens', 'screen_members', 'transitions'])
      expect([table, (c.ctl.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n]).toEqual([table, 0]);
    // Nothing went to the old map routes of an engine either: the snapshot is the only map call.
    expect(engine.calls.filter((call) => call.includes('/map'))).toEqual([expect.stringContaining('/map')]);
    expect(c.ctl.store.mapSnapshots.get(PROJECT)?.snapshot).toEqual(MAP);
  });

  it('on a built-in run control’s own map takes every observation and the engine is asked for no map', async () => {
    const c = setup(null);
    const run = await startRun(c);
    expect(run.checker).toBe('builtin');
    const { obs } = work(c, run);
    c.own.length = 0;
    const answer = await c.ctl.mapProvider.identify(obs, null);
    await c.ctl.engineMap.syncSnapshots();
    expect(c.own).toContain('identify');
    expect(answer.screen).not.toBeNull();
    expect(c.ctl.engineMap.engineSnapshot(PROJECT)).toBeNull();
    expect(c.ctl.store.mapSnapshots.get(PROJECT)).toBeNull();
  });

  it('the snapshot is shown as the engine sent it, with where the app starts, and control edits none of it', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    await startRun(c);
    await c.ctl.engineMap.syncSnapshots();

    expect(c.ctl.engineMap.engineSnapshot(PROJECT)).toEqual({
      project_id: PROJECT,
      snapshot: MAP,
      fetched_at: '2026-12-01T10:00:00.000Z',
      waiting: null,
    });
    expect(c.ctl.mapProvider.startScreen(PROJECT)).toBe('scr:list');
    expect(c.ctl.mapProvider.resolveScreenId('scr:form')).toBe('scr:form');
    // The view in the shape of control's own map says whose map it is and lists nothing made up.
    expect(c.ctl.mapProvider.snapshot(PROJECT)).toMatchObject({ derived_by: 'engine', map_version: 1, screens: [], transitions: [] });
    await expect(c.ctl.mapProvider.rebuild(PROJECT)).rejects.toThrow(/the engine checks this project/);
    await expect(c.ctl.mapProvider.createCorrection(PROJECT, {} as never, 'someone')).rejects.toThrow(/the engine checks this project/);
    expect(c.own).not.toContain('rebuild');
  });

  it('a route is the snapshot’s own edges: from where the agent is, else from where the app starts', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    await startRun(c);
    await c.ctl.engineMap.syncSnapshots();
    const route = (from: string | null, to: string) => c.ctl.engineMap.routeOnSnapshot(PROJECT, from, to);

    expect(route('scr:list', 'scr:form')).toEqual({ hops: [MAP.edges[2]], from_start: false });
    expect(route('scr:form', 'scr:list')).toEqual({ hops: [MAP.edges[3]], from_start: false });
    // No way from the help screen: the route starts where the app starts.
    expect(route('scr:help', 'scr:form')).toEqual({ hops: [MAP.edges[2]], from_start: true });
    expect(route(null, 'scr:list')).toEqual({ hops: [], from_start: true });
    expect(route('scr:list', 'scr:help')).toBeNull();
    expect(route('scr:list', 'scr:nowhere')).toBeNull();
    // Where the start is not known, a route that needs it is not known either.
    expect(snapshotRoute({ ...MAP, start: unknown('no_prior') }, null, 'scr:form')).toBeNull();
    // The call that answers in control's own transitions has none for a snapshot screen and makes none up.
    expect(() => c.ctl.mapProvider.route({ from_screen_id: null, to_screen_id: 'scr:form' } as never)).toThrow(/no known route/);
    expect(c.own).not.toContain('route');
  });

  it('getMap on an engine project is the stored snapshot: its screens, states, edges and start (W08)', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    await startRun(c);
    await c.ctl.engineMap.syncSnapshots();
    expect(c.ctl.store.mapSnapshots.get(PROJECT)).not.toBeNull();

    const res = await c.call('GET', `/api/v1/projects/${PROJECT}/map`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      derived_by: 'engine',
      map_version: 1,
      engine: { snapshot: MAP, fetched_at: '2026-12-01T10:00:00.000Z', waiting: null },
    });
    // The screens the agents were on are listed, by the names the engine gave them.
    expect((res.body.engine.snapshot as MapSnapshotV2).screens.map((s) => s.name)).toEqual(['Task list', 'New task', 'Help']);
    // Nothing in the shape of control's own map is made up beside it.
    expect(res.body).toMatchObject({ screens: [], transitions: [], flows: [] });
  });

  it('a map action that cannot apply to the engine’s map is refused with the reason (W08)', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    await startRun(c);
    await c.ctl.engineMap.syncSnapshots();
    const refused = { status: 409, body: { error: { message: expect.stringMatching(/the engine checks this project/) } } };

    expect(await c.call('POST', `/api/v1/projects/${PROJECT}/map/recompute`)).toMatchObject(refused);
    expect(await c.call('GET', '/api/v1/screens/scr:list')).toMatchObject(refused);
    await expect(c.ctl.mapProvider.mergeDuplicates(PROJECT, {})).rejects.toThrow(/the engine checks this project/);
    expect(c.own).not.toContain('mergeDuplicates');
    expect(c.own).not.toContain('screen');
  });

  it('coverage on an engine run is counted from the snapshot (W08)', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    const run = await startRun(c);
    await c.ctl.engineMap.syncSnapshots();
    const { job } = work(c, run);
    // Nothing recorded yet: three screens known, none shown to be visited by this run.
    expect(c.ctl.runMetrics.compute(run.id, false).coverage).toEqual({ screens_known: 3, screens_visited: 0, ratio: 0 });

    // The job executed a target on the form screen: it was there, and it started where the app starts.
    const on = { project_id: PROJECT, run_id: run.id };
    const a = assignment(job.id, { target: target({ screen_id: 'scr:form', state_id: 'st:form' }) });
    c.ctl.store.assignments.open(a, on, '2026-12-01T10:00:01.000Z');
    c.ctl.store.assignments.close({ assignment_id: a.id, result: { type: 'executed', input_ids: [newRecordId('input')] } }, '2026-12-01T10:00:02.000Z');
    expect(c.ctl.runMetrics.compute(run.id, false).coverage).toEqual({ screens_known: 3, screens_visited: 2, ratio: 2 / 3 });
    // The report of the run counts the same screens.
    expect(c.ctl.mapProvider.sessionCoverage(PROJECT, ['ses_snapshot0001'])).toEqual({ visited: 2, discovered: 0, flows: 0 });
  });

  it('an engine that cannot answer leaves the last snapshot in place and says it is waiting', async () => {
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    await startRun(c);
    await c.ctl.engineMap.syncSnapshots();
    engine.down = true;
    await c.ctl.engineMap.syncSnapshots();
    const shown = c.ctl.engineMap.engineSnapshot(PROJECT);
    expect(shown?.snapshot).toEqual(MAP);
    expect(shown?.waiting).toMatchObject({ known: false, reason: 'infra' });
    // The project stays with the engine: the built-in map does not step in.
    expect(c.ctl.mapProvider.snapshot(PROJECT).derived_by).toBe('engine');
    expect(c.own).not.toContain('snapshot');
  });
});

describe('the snapshots control keeps', () => {
  it('the version moves only when the engine sends a different map, and an unknown answer changes nothing', async () => {
    const stored = new Map<string, { snapshot: MapSnapshotV2; fetched_at: string }>();
    let answer: MapSnapshotV2 | null = MAP;
    let asked = 0;
    const maps = new SnapshotMaps({
      ask: () => {
        asked++;
        return Promise.resolve(answer ? { known: true, value: answer, confidence: 1, source: 'map' } : unknown('not_applicable', 'away'));
      },
      store: {
        get: (p: string) => stored.get(p) ?? null,
        put: (p: string, snapshot: MapSnapshotV2, at: string) => void stored.set(p, { snapshot, fetched_at: at }),
      },
      clock: new ManualClock('2026-12-01T10:00:00.000Z'),
    });
    await maps.sync([PROJECT]);
    await maps.sync([PROJECT]);
    expect([asked, maps.version(PROJECT), maps.projectOfScreen('scr:form')]).toEqual([2, 1, PROJECT]);
    answer = null;
    await maps.sync([]);
    expect([asked, maps.version(PROJECT)]).toEqual([2, 1]);
    await maps.sync([PROJECT]);
    expect(maps.waiting(PROJECT)).toMatchObject({ reason: 'not_applicable' });
    expect(maps.get(PROJECT)?.snapshot).toEqual(MAP);
    // Asked again by itself until the engine answers, then the new map replaces the old one whole.
    answer = { ...MAP, screens: MAP.screens.slice(0, 2) };
    await maps.sync([]);
    expect([maps.waiting(PROJECT), maps.version(PROJECT), maps.projectOfScreen('scr:help')]).toEqual([null, 2, null]);
  });
});
