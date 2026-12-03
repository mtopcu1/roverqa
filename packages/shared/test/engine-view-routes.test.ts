// The engine's read views for the dashboard: act effects, screen elements and revisits. Kept apart from the core and
// map routes, and in engine-openapi.json.
import { describe, expect, it } from 'vitest';
import {
  ActEffect,
  buildEngineOpenApi,
  ElementDetail,
  ElementPattern,
  ENGINE_API_PREFIX,
  ENGINE_CAPABILITIES,
  ENGINE_MAP_ROUTES_V2,
  ENGINE_ROUTES,
  ENGINE_VIEW_ROUTES,
  Revisit,
} from '../src/index.js';

const image = { sha256: 'a'.repeat(64), mime: 'image/png', width: 1280, height: 720 } as const;
const rect = { left: 10, top: 20, width: 100, height: 30 };
const confidence = { score: 0.9, reason_code: 'identity_match:0.9' };

const effect = {
  input_id: 'inp_abcd1',
  step_id: 'stp_abcd1',
  seq: 3,
  summary: "Removed the row 'Buy milk'",
  outcome: 'local',
  settle: 'settled',
  confidence,
  before: image,
  after: image,
  timings: {
    acted_at: '2026-11-30T10:00:00.000Z',
    first_reaction_at: '2026-11-30T10:00:00.120Z',
    settled_at: '2026-11-30T10:00:00.400Z',
  },
};

describe('engine view routes', () => {
  it('live under the engine prefix, apart from the other routes, with unique ids, declared params and a project', () => {
    const other = new Set<string>([...ENGINE_ROUTES, ...ENGINE_MAP_ROUTES_V2].map((r) => r.operationId));
    const ids = ENGINE_VIEW_ROUTES.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ENGINE_VIEW_ROUTES) {
      expect(other.has(r.operationId), r.operationId).toBe(false);
      expect(r.method).toBe('get');
      expect(r.path.startsWith(`${ENGINE_API_PREFIX}/`), r.path).toBe(true);
      const inPath = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      expect(Object.keys(r.params.shape).sort(), r.operationId).toEqual(inPath.sort());
      expect(r.query.safeParse({}).success, r.operationId).toBe(false);
      expect(r.query.safeParse({ project_id: 'prj_test1' }).success, r.operationId).toBe(true);
    }
  });

  it('are in engine-openapi.json, each behind a capability', () => {
    const doc = buildEngineOpenApi() as { paths: Record<string, unknown>; components: { schemas: Record<string, unknown> } };
    for (const r of ENGINE_VIEW_ROUTES) expect(doc.paths[r.path], r.path).toBeDefined();
    expect(Object.keys(doc.components.schemas)).toEqual(expect.arrayContaining(['ActEffectList', 'ElementDetail', 'Revisit']));
    expect(ENGINE_CAPABILITIES).toEqual(expect.arrayContaining(['effects', 'elements', 'revisits']));
  });

  it('an act effect defaults its lists and takes region kinds a newer engine adds', () => {
    const parsed = ActEffect.parse(effect);
    expect(parsed).toMatchObject({ lead_ids: [], regions: [], records: [], elements: [] });
    const region = { kind: 'moved', frame: 'after', rect, label: null, element_id: null };
    expect(ActEffect.safeParse({ ...effect, regions: [region] }).success).toBe(true);
    expect(ActEffect.safeParse({ ...effect, regions: [{ ...region, kind: 'Not A Code' }] }).success).toBe(false);
    expect(ActEffect.safeParse({ ...effect, confidence: { score: 1.2, reason_code: 'x' } }).success).toBe(false);
  });

  it('a pattern never agrees more often than it was seen', () => {
    expect(ElementPattern.safeParse({ id: 'pat_1', effect: 'removes its row', seen: 12, agreeing: 12 }).success).toBe(true);
    expect(ElementPattern.safeParse({ id: 'pat_1', effect: 'removes its row', seen: 3, agreeing: 4 }).success).toBe(false);
  });

  it('an element lists its identity parts with their sources; a newer source parses', () => {
    const el = {
      element_id: 'el_1',
      project_id: 'prj_test1',
      screen_id: 'scr_abcd1',
      label: 'Delete',
      kind: 'icon',
      image: null,
      identity: [
        { source: 'ocr', value: 'Delete', score: 0.98 },
        { source: 'nesting', value: 'icon in row', score: null },
        { source: 'accessibility_name', value: 'Delete task', score: null },
      ],
      uses: [],
      similar: [],
      patterns: [],
      deviations: [],
    };
    expect(ElementDetail.parse(el).identity).toHaveLength(3);
  });

  it('a revisit change without a cause is still a change', () => {
    const visit = { at: '2026-11-30T10:00:00.000Z', session_id: null, observation_id: null, image };
    const change = {
      kind: 'vanished',
      element_id: null,
      label: 'Banner',
      last_rect: rect,
      this_rect: null,
      detail: null,
      explained_by: null,
      confidence: { score: 0.2, reason_code: 'no_cause' },
    };
    const r = Revisit.parse({ id: 'rv_1', screen_id: 'scr_abcd1', last: visit, this: visit, changes: [change] });
    expect(r.changes[0]?.explained_by).toBeNull();
  });
});
