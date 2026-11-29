// One fixture call, answered the way control's router answers it, so the demo and the e2e tests can't accept a
// request control refuses or show a response control would never send.
import { type ApiHandlerResult, type ApiRequest, getRoute, type OperationId, parseStrict } from '@roverqa/shared';
import { ZodError, type z } from 'zod';
import { ApiRequestError } from './api.js';

/** A fixture handler gets the request as control's handler does: params, query and body parsed by the route. */
export type FixtureHandlers = { [O in OperationId]?: (a: ApiRequest<O>) => ApiHandlerResult<O> };

/**
 * Answers one call the way control's router does (packages/control/src/http/app.ts): the route's schemas parse the
 * params, query and body (strict: an unknown key is a 400), a zod error becomes a 400 with its fields, and the result
 * is parsed with the response schema, so the demo sends what control would send, defaults filled.
 */
export function serve(op: OperationId, handler: (a: unknown) => unknown, args: unknown): unknown {
  const route = getRoute(op) as { params?: z.ZodType; query?: z.ZodType; body?: z.ZodType; response: z.ZodType | null };
  const raw = args as { params?: unknown; query?: unknown; body?: unknown };
  let out: unknown;
  try {
    out = handler({
      params: route.params ? route.params.parse(raw.params ?? {}) : {},
      query: route.query ? parseStrict(route.query, raw.query ?? {}) : {},
      body: route.body ? parseStrict(route.body, raw.body) : undefined,
    });
  } catch (e) {
    if (!(e instanceof ZodError)) throw e;
    const fields = e.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw new ApiRequestError(400, 'bad_request', 'validation failed', fields);
  }
  const parsed = route.response?.safeParse(out);
  if (parsed && !parsed.success) throw new ApiRequestError(500, 'internal', `response of ${op} failed validation: ${parsed.error.message}`);
  return parsed ? parsed.data : out;
}
