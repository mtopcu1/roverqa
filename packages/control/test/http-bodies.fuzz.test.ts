// Property tests for untrusted HTTP input: every API route that takes a JSON body, sent any body (not JSON, any
// JSON, objects with the schema's own keys and any values), any query and odd path parameters. Control rejects what
// it can't use with a 4xx and never ends in a 500: no input reaches a handler unparsed or throws past it.
import { API_ROUTES, type ApiRoute } from '@roverqa/shared';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { fuzz } from './helpers/fuzz.js';

const withBody = (API_ROUTES as readonly ApiRoute[]).filter((r) => 'body' in r && r.body);

/** The keys of a route's body schema, when it is an object (so values meet the real parser, not just "not an object"). */
function bodyKeys(r: ApiRoute): string[] {
  const shape = (r as { body?: { shape?: Record<string, unknown> } }).body?.shape;
  return shape ? Object.keys(shape) : [];
}

const value = fc.oneof(fc.jsonValue({ maxDepth: 3 }), fc.string(), fc.constantFrom('', null, 0, -1, 1e308, true, [], {}));

function body(r: ApiRoute) {
  const keys = bodyKeys(r);
  return fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.json({ maxDepth: 3 }),
    fc.constantFrom('', '{', '[]', 'null', '{"__proto__":{"x":1}}', '{"constructor":{"prototype":{}}}', '\u0000'),
    ...(keys.length
      ? [fc.dictionary(fc.constantFrom(...keys, '__proto__', 'extra'), value, { maxKeys: keys.length + 1 }).map((o) => JSON.stringify(o))]
      : []),
  );
}

const b = fixtures();
/** A real id for each path parameter, or something that isn't one. */
const param = (name: string) => {
  const real: Record<string, string> = {
    project_id: b.project.id,
    persona_id: 'per_explorer',
    run_id: b.runs[0]!.id,
    finding_id: b.findings[0]!.id,
  };
  return fc.oneof(
    fc.constant(real[name] ?? 'x'),
    fc.string({ maxLength: 12 }).map(encodeURIComponent),
    fc.constantFrom('..', '%2e%2e', '%00', 'a%2fb', '%25'),
  );
};

const query = fc.oneof(
  fc.constant(''),
  fc.dictionary(fc.string({ maxLength: 6 }), fc.string({ maxLength: 6 }), { maxKeys: 3 }).map((q) => `?${new URLSearchParams(q)}`),
);

let t: ReturnType<typeof testControl>;
beforeAll(() => {
  t = testControl();
});
afterAll(() => t.close());

describe.each(withBody.map((r) => [`${r.method.toUpperCase()} ${r.path}`, r] as const))('%s (property)', (_name, route) => {
  const names = [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
  const path = fc.tuple(...names.map(param)).map((vals) => names.reduce((p, n, i) => p.replace(`{${n}}`, vals[i]!), route.path));

  it('answers any body with a 4xx or a success, never a 500', async () => {
    await fc.assert(
      fc.asyncProperty(path, query, body(route), async (p, q, raw) => {
        const res = await t.app.request(`${p}${q}`, {
          method: route.method.toUpperCase(),
          headers: { authorization: `Bearer ${t.apiToken}`, 'content-type': 'application/json' },
          body: raw,
        });
        if (res.status >= 500) throw new Error(`${res.status}: ${await res.text()}`);
      }),
      fuzz(),
    );
  });
});
