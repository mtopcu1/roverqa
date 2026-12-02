// The engine's map routes (docs/reference/engine-contract.md#map-routes): an engine that serves the map answers these,
// and control's map adapter calls them while the engine is enabled. The answers reuse the shapes control's own map
// already serves (the agent RPCs `screen.identify`, `memory.route`, `memory.recall`, `memory.find_screen`, the
// dashboard's MapSnapshot and the steering ShortlistTarget), so a map from the engine reads like control's own.
//
// Control answers its synchronous map reads from the snapshot it pulls (GET /map/snapshot), never with one call per
// read. Kept in their own list, apart from ENGINE_ROUTES: an engine serves them alongside the core routes, and both
// lists go into engine-openapi.json.
import { z } from 'zod';
import { id, named } from '../common.js';
import { JobId } from '../ids.js';
import { MapSnapshot } from '../model/map.js';
import { RouteEdgeBroken, ShortlistTarget } from '../model/steering.js';
import { RPC_METHODS } from '../protocol.js';
import type { EngineRouteDef } from '../route-def.js';
import { Lead } from './lead.js';
import { EngineId, openEnum } from './open.js';
import { MapSnapshotV2, Targets } from './results.js';
import { ENGINE_API_PREFIX, ENGINE_API_PREFIX_V2 } from './service.js';

const e = (p: string) => `${ENGINE_API_PREFIX}${p}`;
const project = id('project');

/** Most targets one call may ask for. */
export const ENGINE_MAX_TARGETS = 100;

/** The engine's map of a project: the public MapSnapshot, plus the screen most sessions start on. */
export const EngineMapState = named(
  'EngineMapState',
  // `derived_by` is what control tells the dashboard; the engine's map is always the engine's.
  MapSnapshot.omit({ derived_by: true }).extend({
    /** Routes from a fresh start begin here; null while the map has no session start. */
    start_screen_id: id('screen').nullable(),
  }),
);
export type EngineMapState = z.infer<typeof EngineMapState>;

export const EngineIdentifyRequest = named(
  'EngineIdentifyRequest',
  z.object({
    observation: RPC_METHODS['screen.identify'].params.shape.observation,
    predicted_screen_id: id('screen').nullable().default(null),
  }),
);
export type EngineIdentifyRequest = z.input<typeof EngineIdentifyRequest>;

export const EngineIdentifyResponse = named('EngineIdentifyResponse', RPC_METHODS['screen.identify'].result);
export type EngineIdentifyResponse = z.infer<typeof EngineIdentifyResponse>;

export const EngineRouteRequest = named('EngineRouteRequest', RPC_METHODS['memory.route'].params.extend({ project_id: project }));
export type EngineRouteRequest = z.infer<typeof EngineRouteRequest>;
export const EngineRouteResponse = named('EngineRouteResponse', RPC_METHODS['memory.route'].result);
export type EngineRouteResponse = z.infer<typeof EngineRouteResponse>;

export const EngineRecallRequest = named('EngineRecallRequest', z.object({ project_id: project, area: z.string().optional() }));
export type EngineRecallRequest = z.infer<typeof EngineRecallRequest>;
export const EngineRecallResponse = named('EngineRecallResponse', RPC_METHODS['memory.recall'].result);
export type EngineRecallResponse = z.infer<typeof EngineRecallResponse>;

export const EngineFindScreenRequest = named(
  'EngineFindScreenRequest',
  RPC_METHODS['memory.find_screen'].params.extend({ project_id: project }),
);
export type EngineFindScreenRequest = z.input<typeof EngineFindScreenRequest>;
export const EngineFindScreenResponse = named('EngineFindScreenResponse', RPC_METHODS['memory.find_screen'].result);
export type EngineFindScreenResponse = z.infer<typeof EngineFindScreenResponse>;

export const EngineCoverageRequest = named(
  'EngineCoverageRequest',
  z.object({ project_id: project, session_ids: z.array(id('session')).max(1000) }),
);
export type EngineCoverageRequest = z.infer<typeof EngineCoverageRequest>;
/** Screens these sessions reached, screens first seen in them, and the project's flows they cover. */
export const EngineCoverage = named(
  'EngineCoverage',
  z.object({
    visited: z.number().int().nonnegative(),
    discovered: z.number().int().nonnegative(),
    flows: z.number().int().nonnegative(),
  }),
);
export type EngineCoverage = z.infer<typeof EngineCoverage>;

export const EngineRecorded = named('EngineRecorded', z.object({ recorded: z.literal(true) }));
export type EngineRecorded = z.infer<typeof EngineRecorded>;

/** Where a steering item comes from. Open: a newer engine may add sources. */
export const STEER_SOURCES = ['revisit_new', 'untried', 'pair_untried', 'thin_pattern', 'stale'] as const;
export const SteerSource = named('SteerSource', openEnum(STEER_SOURCES));
export type SteerSource = z.infer<typeof SteerSource>;

export const EngineSteeringRequest = named(
  'EngineSteeringRequest',
  z.object({
    project_id: project,
    area: z.string().min(1).optional(),
    screen_id: id('screen').optional(),
    limit: z.number().int().min(1).max(200).default(50),
  }),
);
export type EngineSteeringRequest = z.input<typeof EngineSteeringRequest>;

/** One thing the engine would like an agent to try next: a shortlist target, ranked, and why. */
export const EngineSteerItem = named(
  'EngineSteerItem',
  z.object({
    target: ShortlistTarget,
    source: SteerSource,
    rule_id: z.string().nullable(),
    element_id: EngineId.nullable(),
    fact_id: z.string().nullable(),
    /** One line: why this target. */
    why: z.string(),
  }),
);
export type EngineSteerItem = z.infer<typeof EngineSteerItem>;

export const EngineSteering = named('EngineSteering', z.object({ items: z.array(EngineSteerItem) }));
export type EngineSteering = z.infer<typeof EngineSteering>;

/** A user filed a warning: the engine marks it promoted (`status: promoted`, `promoted_at`). Suspects are refused. */
export const PromoteLeadRequest = named('PromoteLeadRequest', z.object({ project_id: project }));
export type PromoteLeadRequest = z.infer<typeof PromoteLeadRequest>;

/**
 * A user dismissed a warning: the engine marks it dismissed (`status: dismissed`), so it never goes to verification
 * and is served dismissed from then on. Safe to repeat. Suspects are refused; so is a warning already promoted.
 */
export const DismissLeadRequest = named('DismissLeadRequest', z.object({ project_id: project }));
export type DismissLeadRequest = z.infer<typeof DismissLeadRequest>;

export const ENGINE_MAP_ROUTES = [
  {
    method: 'post',
    path: e('/map/observations'),
    operationId: 'engineMapIdentify',
    summary: 'Identify the screen an observation shows',
    tag: 'engine',
    body: EngineIdentifyRequest,
    response: EngineIdentifyResponse,
  },
  {
    method: 'get',
    path: e('/map/snapshot'),
    operationId: 'engineMapSnapshot',
    summary: "A project's map",
    tag: 'engine',
    query: z.object({ project_id: project }),
    response: EngineMapState,
  },
  {
    method: 'post',
    path: e('/map/route'),
    operationId: 'engineMapRoute',
    summary: 'The shortest replayable route between two screens',
    tag: 'engine',
    body: EngineRouteRequest,
    response: EngineRouteResponse,
  },
  {
    method: 'post',
    path: e('/map/broken-edges'),
    operationId: 'engineMapEdgeBroken',
    summary: 'A route edge broke on replay',
    tag: 'engine',
    body: RouteEdgeBroken,
    response: EngineRecorded,
  },
  {
    method: 'post',
    path: e('/map/recall'),
    operationId: 'engineMapRecall',
    summary: 'What the map remembers, for an agent',
    tag: 'engine',
    body: EngineRecallRequest,
    response: EngineRecallResponse,
  },
  {
    method: 'post',
    path: e('/map/find-screen'),
    operationId: 'engineMapFindScreen',
    summary: 'Known screens by name or description',
    tag: 'engine',
    body: EngineFindScreenRequest,
    response: EngineFindScreenResponse,
  },
  {
    method: 'post',
    path: e('/map/coverage'),
    operationId: 'engineMapCoverage',
    summary: 'Coverage of a set of sessions',
    tag: 'engine',
    body: EngineCoverageRequest,
    response: EngineCoverage,
  },
  {
    method: 'post',
    path: e('/map/steering'),
    operationId: 'engineSteeringFeed',
    summary: 'What to try next, ranked',
    tag: 'engine',
    body: EngineSteeringRequest,
    response: EngineSteering,
  },
  {
    method: 'post',
    path: e('/leads/{lead_id}/promote'),
    operationId: 'enginePromoteLead',
    summary: 'Promote a warning so it is verified',
    tag: 'engine',
    params: z.object({ lead_id: EngineId }),
    body: PromoteLeadRequest,
    response: Lead,
  },
  {
    method: 'post',
    path: e('/leads/{lead_id}/dismiss'),
    operationId: 'engineDismissLead',
    summary: 'Dismiss a warning so it is never verified',
    tag: 'engine',
    params: z.object({ lead_id: EngineId }),
    body: DismissLeadRequest,
    response: Lead,
  },
] as const satisfies readonly EngineRouteDef[];

// ---------------------------------------------------------------------------------------------------------------------
// Contract version 2: targets and the map snapshot by id. These routes stand beside the ones above.

/** What a job could try next: at most `limit` targets, near `home_area` first when one is given. */
export const TargetsRequest = named(
  'TargetsRequest',
  z.object({
    project_id: project,
    job_id: JobId,
    home_area: z.string().min(1).max(300).optional(),
    limit: z.number().int().min(1).max(ENGINE_MAX_TARGETS),
  }),
);
export type TargetsRequest = z.infer<typeof TargetsRequest>;

const e2 = (p: string) => `${ENGINE_API_PREFIX_V2}${p}`;

export const ENGINE_MAP_ROUTES_V2 = [
  {
    method: 'post',
    path: e2('/targets'),
    operationId: 'engineTargets',
    summary: 'The targets left for a job: an empty list when nothing is left, unknown when the engine cannot say',
    tag: 'engine',
    body: TargetsRequest,
    response: Targets,
  },
  {
    method: 'get',
    path: e2('/map'),
    operationId: 'engineMapSnapshotV2',
    summary: "A project's map: screens, their states and the edges between states",
    tag: 'engine',
    query: z.object({ project_id: project }),
    response: MapSnapshotV2,
  },
] as const satisfies readonly EngineRouteDef[];
