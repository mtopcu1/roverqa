// The engine's map routes: an engine that serves the map answers in the shapes control's own map serves, so control's
// adapter reads them like its own map. Kept apart from ENGINE_ROUTES, and in engine-openapi.json.
import { describe, expect, it } from 'vitest';
import {
  buildEngineOpenApi,
  DismissLeadRequest,
  ENGINE_API_PREFIX,
  ENGINE_MAP_ROUTES,
  ENGINE_ROUTES,
  EngineIdentifyRequest,
  EngineMapState,
  EngineSteering,
  EngineSteeringRequest,
  MapSnapshot,
  STEER_SOURCES,
} from '../src/index.js';

const target = {
  target_id: 'scr_abcd1#save',
  screen_id: 'scr_abcd1',
  screen_name: 'Tasks › List',
  area: 'Tasks',
  kind: 'element',
  element: null,
  region_band: null,
  score: 0.8,
  reason: 'never tried',
  random: false,
};

describe('engine map routes', () => {
  it('live under the engine prefix, apart from the core routes, with unique ids and declared path params', () => {
    const core = new Set<string>(ENGINE_ROUTES.map((r) => r.operationId));
    const ids = ENGINE_MAP_ROUTES.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ENGINE_MAP_ROUTES) {
      expect(core.has(r.operationId), r.operationId).toBe(false);
      expect(r.path.startsWith(`${ENGINE_API_PREFIX}/`), r.path).toBe(true);
      const inPath = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      const declared = 'params' in r && r.params ? Object.keys(r.params.shape) : [];
      expect(declared.sort(), r.operationId).toEqual(inPath.sort());
    }
  });

  it('are in engine-openapi.json', () => {
    const doc = buildEngineOpenApi() as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    for (const r of ENGINE_MAP_ROUTES) expect(doc.paths[r.path], r.path).toBeDefined();
    expect(Object.keys(doc.components.schemas)).toEqual(expect.arrayContaining(['EngineMapState', 'EngineSteering']));
  });

  it('a map state is a MapSnapshot with the start screen', () => {
    const state = {
      project_id: 'prj_test1',
      map_version: 3,
      derivation: null,
      screens: [],
      transitions: [],
      flows: [],
      open_uncertain_pairs: 0,
      active_claims: [],
      start_screen_id: null,
    };
    expect(EngineMapState.parse(state)).toEqual(state);
    expect(EngineMapState.safeParse({ ...state, start_screen_id: undefined }).success).toBe(false);
    // Who derives the map is control's to say to the dashboard, not the engine's: dropped here.
    expect(EngineMapState.parse({ ...state, derived_by: 'engine' })).toEqual(state);
    expect(MapSnapshot.parse({ ...state, derived_by: 'engine' }).derived_by).toBe('engine');
    expect(MapSnapshot.parse(state).derived_by).toBeUndefined();
  });

  it('identify defaults the predicted screen to none', () => {
    const shape = EngineIdentifyRequest.shape.predicted_screen_id;
    expect(shape.parse(undefined)).toBeNull();
  });

  it('steering items parse with a known or a newer source; the limit defaults to 50', () => {
    const item = { target, source: STEER_SOURCES[0], rule_id: null, element_id: 'el_1', fact_id: null, why: 'new here' };
    expect(EngineSteering.parse({ items: [item] }).items[0]?.source).toBe('revisit_new');
    expect(EngineSteering.safeParse({ items: [{ ...item, source: 'from_the_future' }] }).success).toBe(true);
    expect(EngineSteering.safeParse({ items: [{ ...item, source: 'Not A Code' }] }).success).toBe(false);
    expect(EngineSteeringRequest.parse({ project_id: 'prj_test1' }).limit).toBe(50);
    expect(EngineSteeringRequest.safeParse({ project_id: 'prj_test1', limit: 201 }).success).toBe(false);
  });

  it('dismissing a warning names the project and answers the lead', () => {
    const route = ENGINE_MAP_ROUTES.find((r) => r.operationId === 'engineDismissLead');
    expect(route?.method).toBe('post');
    expect(route?.path).toBe(`${ENGINE_API_PREFIX}/leads/{lead_id}/dismiss`);
    expect(DismissLeadRequest.safeParse({ project_id: 'prj_test1' }).success).toBe(true);
    expect(DismissLeadRequest.safeParse({}).success).toBe(false);
  });
});
