// Builds the OpenAPI 3.1 document from the zod route table. `pnpm gen:openapi` writes it to openapi.json; a test
// fails if the committed file is stale.
import { z } from 'zod';
import { API_ROUTES, type RouteDef } from './api.js';
import { registry } from './common.js';
import { ENGINE_MAP_ROUTES, ENGINE_MAP_ROUTES_V2 } from './engine/map-routes.js';
import { ENGINE_ROUTES, ENGINE_ROUTES_V2, type EngineRouteDef } from './engine/routes.js';
import { ENGINE_RULESET_ROUTES } from './engine/ruleset-routes.js';
import { ENGINE_CONTRACT_HEADER, ENGINE_CONTRACT_VERSION, SUPPORTED_ENGINE_CONTRACT_VERSIONS } from './engine/service.js';
import { ENGINE_VIEW_ROUTES } from './engine/view-routes.js';
import { PROTOCOL_VERSION } from './protocol.js';

export const API_VERSION = '0.1.0';

type Json = Record<string, unknown>;

function strip(schema: Json): Json {
  const { $schema: _s, $id: _i, ...rest } = schema;
  return rest;
}

type Registry = ReturnType<typeof z.registry<{ id: string; description?: string }>>;

/** A copy of the shared registry, so naming unnamed route schemas here leaves the shared one as it was. */
function localRegistry(): Registry {
  const local: Registry = z.registry<{ id: string; description?: string }>();
  for (const schema of (registry as unknown as { _idmap: Map<string, z.ZodType> })._idmap.values()) {
    const meta = registry.get(schema);
    if (meta) local.add(schema, meta);
  }
  return local;
}

function ensureNamed(reg: Registry, schema: z.ZodType, fallback: string): string {
  const meta = reg.get(schema);
  if (meta?.id) return meta.id;
  reg.add(schema, { id: fallback });
  return fallback;
}

const REF = '#/components/schemas/';
const INPUT_REF = '#/input/';
const refsIn = (v: Json): string[] => [...JSON.stringify(v).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);

/**
 * Request bodies in input io (D3, amended by W28): a field with a default is optional for the client. A body
 * component whose input shape differs from its output shape gets a `<Name>Input` twin, and so does every component
 * it reaches that differs; bodies point at the twin. Responses and the plain names stay in output io.
 */
function inputTwins(
  reg: Registry,
  output: Record<string, Json>,
  bodyNames: string[],
): { schemas: Record<string, Json>; name: (n: string) => string } {
  const input = (
    z.toJSONSchema(reg, {
      target: 'draft-2020-12',
      io: 'input',
      uri: (id) => `${INPUT_REF}${id}`,
      unrepresentable: 'any',
      // zod leaves input objects open; control refuses unknown keys in request bodies (W4), so say so.
      override: (ctx) => {
        const def = (ctx.zodSchema as unknown as { _zod: { def: { type: string; catchall?: unknown } } })._zod.def;
        if (def.type === 'object' && !def.catchall && ctx.jsonSchema.additionalProperties === undefined)
          ctx.jsonSchema.additionalProperties = false;
      },
    }) as {
      schemas: Record<string, Json>;
    }
  ).schemas;
  const plain = (v: Json) => JSON.stringify(v).split(INPUT_REF).join(REF);
  // Components reachable from a request body, in the input graph.
  const reach = new Set<string>();
  const todo = [...bodyNames];
  while (todo.length) {
    const n = todo.pop()!;
    if (reach.has(n) || !input[n]) continue;
    reach.add(n);
    for (const r of refsIn(input[n]!)) if (r.startsWith(INPUT_REF)) todo.push(r.slice(INPUT_REF.length));
  }
  // Differs itself, or reaches one that differs.
  const differs = new Set([...reach].filter((n) => plain(input[n]!) !== JSON.stringify(output[n])));
  for (let grew = true; grew; ) {
    grew = false;
    for (const n of reach)
      if (!differs.has(n) && refsIn(input[n]!).some((r) => differs.has(r.slice(INPUT_REF.length)))) {
        differs.add(n);
        grew = true;
      }
  }
  const name = (n: string) => (differs.has(n) ? `${n}Input` : n);
  const schemas: Record<string, Json> = {};
  for (const n of differs) {
    const text = JSON.stringify(input[n]).replace(/"#\/input\/([^"]+)"/g, (_m, id: string) => JSON.stringify(`${REF}${name(id)}`));
    schemas[name(n)] = JSON.parse(text) as Json;
  }
  return { schemas, name };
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

/** A route of either table; the tag is the only difference. */
type AnyRoute = RouteDef | EngineRouteDef;

interface DocSpec {
  routes: readonly AnyRoute[];
  /** Component name of the body every error answer carries. */
  error: string;
  /** Keep only the components the routes (and the error body) reach. Off for the control API: it lists them all. */
  prune: boolean;
}

/** The components reachable from `roots`, following $refs. */
function reachable(schemas: Record<string, Json>, roots: string[]): Set<string> {
  const seen = new Set<string>();
  const todo = [...roots];
  for (let n = todo.pop(); n !== undefined; n = todo.pop()) {
    const schema = schemas[n];
    if (seen.has(n) || !schema) continue;
    seen.add(n);
    for (const r of refsIn(schema)) if (r.startsWith(REF)) todo.push(r.slice(REF.length));
  }
  return seen;
}

function buildDoc({ routes, error, prune }: DocSpec): { paths: Record<string, Record<string, Json>>; schemas: Record<string, Json> } {
  // Name every body/response schema first so the components pass can $ref them.
  const reg = localRegistry();
  const names = new Map<AnyRoute, { body?: string; response?: string }>();
  for (const r of routes) {
    names.set(r, {
      body: r.body ? ensureNamed(reg, r.body, `${cap(r.operationId)}Body`) : undefined,
      response: r.response ? ensureNamed(reg, r.response, `${cap(r.operationId)}Response`) : undefined,
    });
  }
  const ref = (n: string) => ({ $ref: `${REF}${n}` });
  const all = z.toJSONSchema(reg, {
    target: 'draft-2020-12',
    uri: (id) => `${REF}${id}`,
    unrepresentable: 'any',
  }) as { schemas: Record<string, Json> };
  const bodyNames = [...names.values()].flatMap((n) => (n.body ? [n.body] : []));
  const twins = inputTwins(reg, all.schemas, bodyNames);
  const schemas = Object.fromEntries(
    Object.entries({ ...all.schemas, ...twins.schemas })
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
        default: { description: 'Error', content: { 'application/json': { schema: ref(error) } } },
      },
      ...(r.public ? { security: [] } : {}),
    };
    if (n.body) op.requestBody = { required: true, content: { 'application/json': { schema: ref(twins.name(n.body)) } } };
    else if (r.bodyContentType)
      op.requestBody = { required: true, content: { [r.bodyContentType]: { schema: { type: 'string', format: 'binary' } } } };
    paths[r.path] ??= {};
    (paths[r.path] as Record<string, Json>)[r.method] = op;
  }
  if (!prune) return { paths, schemas };
  const keep = reachable(schemas, [error, ...refsIn(paths).map((r) => r.slice(REF.length))]);
  return { paths, schemas: Object.fromEntries(Object.entries(schemas).filter(([k]) => keep.has(k))) };
}

export function buildOpenApi(): Json {
  const { paths, schemas } = buildDoc({ routes: API_ROUTES, error: 'ApiError', prune: false });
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

/**
 * The engine's API (engine/routes.ts), served by an engine and called by control: engine-openapi.json. Only the
 * components its routes reach.
 */
export function buildEngineOpenApi(): Json {
  const { paths, schemas } = buildDoc({
    routes: [
      ...ENGINE_ROUTES,
      ...ENGINE_MAP_ROUTES,
      ...ENGINE_VIEW_ROUTES,
      ...ENGINE_RULESET_ROUTES,
      ...ENGINE_ROUTES_V2,
      ...ENGINE_MAP_ROUTES_V2,
    ],
    error: 'EngineError',
    prune: true,
  });
  return {
    openapi: '3.1.0',
    info: {
      title: 'Rover QA engine API',
      version: `${ENGINE_CONTRACT_VERSION}.0.0`,
      description: `What an optional engine service serves to Rover QA control. Engine contract version ${ENGINE_CONTRACT_VERSION} (supported: ${SUPPORTED_ENGINE_CONTRACT_VERSIONS.join(', ')}); send the negotiated one in the \`${ENGINE_CONTRACT_HEADER}\` header after hello. Generated from @roverqa/shared zod schemas. Do not edit by hand; run \`pnpm gen\`.`,
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
    },
    servers: [{ url: '/' }],
    security: [{ bearer: [] }],
    paths,
    components: { schemas, securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  };
}
