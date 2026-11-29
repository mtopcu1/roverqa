// Types derived from the route table (API_ROUTES): what a client sends and gets, and what a server handler takes
// and returns, per operation.
import type { z } from 'zod';
import type { API_ROUTES } from './api.js';

export type ApiRoute = (typeof API_ROUTES)[number];
export type OperationId = ApiRoute['operationId'];
export type RouteById<O extends OperationId> = Extract<ApiRoute, { operationId: O }>;
export type ApiResponse<O extends OperationId> = RouteById<O>['response'] extends z.ZodType ? z.infer<RouteById<O>['response']> : never;
export type ApiBody<O extends OperationId> = RouteById<O> extends { body: z.ZodType } ? z.input<RouteById<O>['body']> : never;

// Client side: what a caller sends. Path params and query as the client writes them.
export type ApiParams<O extends OperationId> = RouteById<O> extends { params: infer P extends z.ZodType } ? z.input<P> : never;
export type ApiQuery<O extends OperationId> = RouteById<O> extends { query: infer Q extends z.ZodType } ? Partial<z.output<Q>> : never;

/** Server side: the request a handler gets, after the route's schemas parsed it (zod output types). */
export interface ApiRequest<O extends OperationId> {
  params: RouteById<O> extends { params: infer P extends z.ZodType } ? z.output<P> : Record<string, never>;
  query: RouteById<O> extends { query: infer Q extends z.ZodType } ? z.output<Q> : Record<string, never>;
  body: RouteById<O> extends { body: infer B extends z.ZodType } ? z.output<B> : undefined;
}

/** What a handler returns: anything the route's response schema accepts (it parses the result before sending). */
export type ApiHandlerResult<O extends OperationId> = RouteById<O>['response'] extends z.ZodType
  ? z.input<RouteById<O>['response']>
  : unknown;

/**
 * One handler per HTTP operation, keyed by operationId and typed by its route. `Ctx` is the server's context,
 * `Extra` what it adds to each request, `Raw` a response type the server sends as is (e.g. a file).
 */
export type ApiHandlerTable<Ctx, Extra = object, Raw = never> = {
  [O in Exclude<OperationId, 'agentWebSocket'>]: (
    ctx: Ctx,
    req: ApiRequest<O> & Extra,
  ) => ApiHandlerResult<O> | Raw | Promise<ApiHandlerResult<O> | Raw>;
};
