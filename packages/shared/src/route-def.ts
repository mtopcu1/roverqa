// The shape of one route in the API and engine route tables (api.ts, engine/*routes.ts): a file of its own so the
// tables and the models they use can share it without importing api.ts.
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
