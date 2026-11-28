import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registry } from '../src/common.js';
import { API_ROUTES, buildOpenApi } from '../src/index.js';

describe('openapi', () => {
  it('committed openapi.json is up to date (run `pnpm gen` if this fails)', () => {
    const committed = JSON.parse(readFileSync(fileURLToPath(new URL('../openapi.json', import.meta.url)), 'utf8'));
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildOpenApi())));
  });

  it('has unique operation ids and declares every path parameter', () => {
    const ids = API_ROUTES.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of API_ROUTES) {
      const inPath = [...r.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      const declared = 'params' in r && r.params ? Object.keys(r.params.shape) : [];
      expect(declared.sort(), r.operationId).toEqual(inPath.sort());
    }
  });

  it('resolves every $ref', () => {
    const doc = buildOpenApi() as { components: { schemas: Record<string, unknown> } };
    const refs = JSON.stringify(doc).match(/"#\/components\/schemas\/[^"]+"/g) ?? [];
    for (const r of new Set(refs)) {
      const name = r.slice(1, -1).split('/').pop() as string;
      expect(doc.components.schemas[name], name).toBeDefined();
    }
  });

  it('request bodies list only the fields a client must send (defaults are optional)', () => {
    type Doc = {
      paths: Record<
        string,
        Record<string, { operationId: string; requestBody?: { content: Record<string, { schema: { $ref: string } }> } }>
      >;
      components: { schemas: Record<string, { required?: string[] }> };
    };
    const doc = buildOpenApi() as Doc;
    const body = (op: string) => {
      for (const methods of Object.values(doc.paths))
        for (const o of Object.values(methods))
          if (o.operationId === op)
            return doc.components.schemas[o.requestBody!.content['application/json']!.schema.$ref.split('/').pop()!]!;
      throw new Error(op);
    };
    expect(body('startRun').required ?? []).toEqual(['fleet']);
    expect(body('stopRun').required ?? []).toEqual([]);
    // Responses keep the output shape: what control sends always has every field.
    expect(doc.components.schemas.Settings!.required).toContain('brain');
  });

  it('building the document does not name schemas in the shared registry', () => {
    const before = JSON.stringify(Object.keys(z.toJSONSchema(registry, { unrepresentable: 'any' }).schemas).sort());
    buildOpenApi();
    const after = JSON.stringify(Object.keys(z.toJSONSchema(registry, { unrepresentable: 'any' }).schemas).sort());
    expect(after).toBe(before);
  });
});
