// The map as a snapshot: a run the engine checks uses the engine's map as it was sent. Control shows it and routes
// with it, and builds no map of its own beside it; a built-in run keeps control's own map, as before.
import { known, type MapSnapshotV2, type Run, type ScreenObservation, type Step, type Target, unknown } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { SnapshotMaps } from '../src/engine/map-store.js';
import type { MapProvider } from '../src/map/provider.js';
import { edgesAway, wayTo } from '../src/steering/place.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';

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

  it('a way is the snapshot’s own edges from where the job stands, and only steps that have a label', async () => {
    const at = (screen: string, state: string) => ({ id: `tgt:${state}`, screen_id: screen, state_id: state }) as unknown as Target;
    const labels = (el: string) => (el === 'el:new' ? 'New task' : null);
    const here = known(['st:list-filtered'], 1, 'last_assignment');

    // On the screen of the target: nothing to walk.
    expect(wayTo(MAP, here, at('scr:list', 'st:list'), labels)).toMatchObject({ known: true, value: [] });
    // The edge with a labelled control is the way; the unlabelled press from the other state is not offered.
    expect(wayTo(MAP, here, at('scr:form', 'st:form'), labels)).toMatchObject({
      known: true,
      value: [
        {
          kind: 'press',
          label: 'New task',
          from_state_id: 'st:list-filtered',
          to_state_id: 'st:form',
          to_screen_id: 'scr:form',
          to_screen_name: 'New task',
        },
      ],
    });
    expect(wayTo(MAP, known(['st:list'], 1, 'app_start'), at('scr:form', 'st:form'), labels)).toMatchObject({
      known: false,
      reason: 'no_prior',
    });
    expect(wayTo(MAP, here, at('scr:help', 'st:help'), labels)).toMatchObject({ known: false, reason: 'no_prior' });
    // Where the job stands is not known: neither is the way, for the same reason.
    expect(wayTo(MAP, unknown('not_tracked'), at('scr:form', 'st:form'), labels)).toEqual(unknown('not_tracked'));

    // Near targets first: same screen 0, one edge 1, no way Infinity.
    const away = edgesAway(MAP, ['st:list'], [at('scr:list', 'st:list-filtered'), at('scr:form', 'st:form'), at('scr:help', 'st:help')]);
    expect([...away.values()]).toEqual([0, 1, Number.POSITIVE_INFINITY]);

    // The call that answers in control's own transitions has none for a snapshot screen and makes none up.
    const engine = new FakeRecordEngine();
    engine.maps.set(PROJECT, MAP);
    const c = setup(engine);
    await startRun(c);
    await c.ctl.engineMap.syncSnapshots();
    expect(() => c.ctl.mapProvider.route({ from_screen_id: null, to_screen_id: 'scr:form' } as never)).toThrow(/no known route/);
    expect(c.own).not.toContain('route');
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
