// The route table's types, apart from api.ts: the API's and the engine's route lists (api.ts, model/engine-views.ts,
// engine/*-routes.ts) all import them from here, so none of those modules has to import another to type its routes.
// A leaf: it imports nothing from this package.
import type { z } from 'zod';

export const API_PREFIX = '/api/v1';

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

export interface RouteDef {
  method: HttpMethod;
  /** OpenAPI-style path, e.g. /api/v1/runs/{run_id}. */
  path: string;
  operationId: string;
  summary: string;
  tag:
    | 'auth'
    | 'projects'
    | 'settings'
    | 'runs'
    | 'agents'
    | 'map'
    | 'findings'
    | 'usage'
    | 'blobs'
    | 'events'
    | 'hosts'
    | 'agent-transport'
    | 'host-transport';
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Non-JSON request body (blob upload). */
  bodyContentType?: string;
  response: z.ZodType | null;
  /** Non-JSON response (images, SSE, websocket upgrade). */
  responseContentType?: string;
  status?: number;
  /** Route is open without auth. */
  public?: boolean;
}

/** A control API route shape, tagged `engine`: the engine's routes are not control's. */
export type EngineRouteDef = Omit<RouteDef, 'tag'> & { tag: 'engine' };
