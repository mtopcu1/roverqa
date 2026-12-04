// The engine's map routes (docs/reference/engine-contract.md#map-routes): the targets left for a job and the map
// snapshot by opaque id. Control shows the snapshot and routes with it; it builds no second map beside it. Kept in
// their own list, apart from ENGINE_ROUTES_V2; both go into engine-openapi.json.
import { z } from 'zod';
import { id, named } from '../common.js';
import { JobId } from '../ids.js';
import type { EngineRouteDef } from '../route-def.js';
import { MapSnapshotV2, Targets } from './results.js';
import { ENGINE_API_PREFIX_V2 } from './service.js';

const project = id('project');

/** Most targets one call may ask for. */
export const ENGINE_MAX_TARGETS = 100;

/**
 * What a job could try next: at most `limit` targets. `job_id` names the asking job, so the engine can put first what
 * is near where that job stands.
 */
export const TargetsRequest = named(
  'TargetsRequest',
  z.object({
    project_id: project,
    job_id: JobId,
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
