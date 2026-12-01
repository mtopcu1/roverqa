// The shape of a control API route (API_ROUTES in api.ts). A leaf module: route tables kept next to their shapes
// (model/leads.ts) import it without importing api.ts, which spreads them in.
import type { z } from 'zod';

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
