// Builds the OpenAPI 3.1 document from the zod route table. `pnpm gen:openapi` writes it to openapi.json; a test
// fails if the committed file is stale.
import { z } from 'zod';
import { API_ROUTES, type RouteDef } from './api.js';
import { registry } from './common.js';
import { PROTOCOL_VERSION } from './protocol.js';

export const API_VERSION = '0.1.0';

type Json = Record<string, unknown>;

function strip(schema: Json): Json {
  const { $schema: _s, $id: _i, ...rest } = schema;
  return rest;
}

function ensureNamed(schema: z.ZodType, fallback: string): string {
  const meta = registry.get(schema);
  if (meta?.id) return meta.id;
  registry.add(schema, { id: fallback });
  return fallback;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function paramList(obj: z.ZodObject | undefined, where: 'path' | 'query'): Json[] {
  if (!obj) return [];
  return Object.entries(obj.shape).map(([name, s]) => {
    const schema = z.toJSONSchema(s as z.ZodType, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json;
    return {
      name,
      in: where,
      required: where === 'path' || !(s as z.ZodType).safeParse(undefined).success,
      schema: strip(schema),
    };
  });
}

export function buildOpenApi(): Json {
  const routes = API_ROUTES as readonly RouteDef[];
  // Name every body/response schema first so the components pass can $ref them.
  const names = new Map<RouteDef, { body?: string; response?: string }>();
  for (const r of routes) {
    names.set(r, {
      body: r.body ? ensureNamed(r.body, `${cap(r.operationId)}Body`) : undefined,
      response: r.response ? ensureNamed(r.response, `${cap(r.operationId)}Response`) : undefined,
    });
  }
  const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
  const all = z.toJSONSchema(registry, {
    target: 'draft-2020-12',
    uri: (id) => `#/components/schemas/${id}`,
    unrepresentable: 'any',
  }) as { schemas: Record<string, Json> };
  const schemas = Object.fromEntries(
    Object.entries(all.schemas)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, strip(v)]),
  );

  const paths: Record<string, Record<string, Json>> = {};
  for (const r of routes) {
    const n = names.get(r) ?? {};
    const status = String(r.status ?? 200);
    let content: Json | undefined;
    if (n.response) content = { [r.responseContentType ?? 'application/json']: { schema: ref(n.response) } };
    else if (r.responseContentType) content = { [r.responseContentType]: { schema: { type: 'string', format: 'binary' } } };
    const op: Json = {
      operationId: r.operationId,
      summary: r.summary,
      tags: [r.tag],
      parameters: [...paramList(r.params, 'path'), ...paramList(r.query, 'query')],
      responses: {
        [status]: { description: r.summary, ...(content ? { content } : {}) },
        default: { description: 'Error', content: { 'application/json': { schema: ref('ApiError') } } },
      },
      ...(r.public ? { security: [] } : {}),
    };
    if (n.body) op.requestBody = { required: true, content: { 'application/json': { schema: ref(n.body) } } };
    else if (r.bodyContentType)
      op.requestBody = { required: true, content: { [r.bodyContentType]: { schema: { type: 'string', format: 'binary' } } } };
    paths[r.path] ??= {};
    (paths[r.path] as Record<string, Json>)[r.method] = op;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Rover QA control API',
      version: API_VERSION,
      description: `Generated from @roverqa/shared zod schemas. Agent protocol version ${PROTOCOL_VERSION}. Do not edit by hand; run \`pnpm gen\`.`,
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
    },
    servers: [{ url: '/' }],
    security: [{ session: [] }, { bearer: [] }],
    paths,
    components: {
      schemas,
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: 'roverqa_session' },
        bearer: { type: 'http', scheme: 'bearer' },
      },
    },
  };
}
