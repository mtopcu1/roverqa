import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { API_ROUTES, type ApiRoute, ProjectPatch, parseStrict, UpdateSettingsRequest, unknownKeys } from '../src/index.js';

describe('unknownKeys', () => {
  const S = z.object({
    a: z.string().optional(),
    nested: z.object({ b: z.number() }).nullable().default(null),
    list: z.array(z.object({ c: z.boolean() })).optional(),
    rec: z.record(z.string(), z.object({ d: z.string() })).optional(),
    pick: z
      .discriminatedUnion('kind', [z.object({ kind: z.literal('x'), x: z.string() }), z.object({ kind: z.literal('y'), y: z.string() })])
      .optional(),
    open: z.looseObject({ e: z.string() }).optional(),
  });

  it('finds unknown keys at every level, in arrays, records and union options', () => {
    const input = {
      a: 'ok',
      typo: 1,
      nested: { b: 1, bb: 2 },
      list: [{ c: true }, { c: false, cc: 1 }],
      rec: { k: { d: 'v', dd: 1 } },
      pick: { kind: 'y', y: 'v', x: 'wrong option field' },
      open: { e: 'v', anything: 1 },
    };
    expect(unknownKeys(S, input)).toEqual([
      { path: '', keys: ['typo'] },
      { path: 'nested', keys: ['bb'] },
      { path: 'list.1', keys: ['cc'] },
      { path: 'rec.k', keys: ['dd'] },
      { path: 'pick', keys: ['x'] },
    ]);
  });

  it('accepts a valid input, and parseStrict throws a ZodError that names the keys', () => {
    expect(unknownKeys(S, { a: 'x', nested: null })).toEqual([]);
    expect(parseStrict(S, { a: 'x' })).toEqual({ a: 'x', nested: null });
    expect(() => parseStrict(S, { a: 'x', nmae: 1 })).toThrow(/Unrecognized key: \\"nmae\\"/);
  });

  it('works on the patch bodies, whose schemas are built at run time', () => {
    expect(unknownKeys(ProjectPatch, { github: { lables: [] } })).toEqual([{ path: 'github', keys: ['lables'] }]);
    expect(unknownKeys(UpdateSettingsRequest, { usage_caps: { pause_fleet_seven_day_pct: 50 } })).toEqual([]);
    expect(unknownKeys(UpdateSettingsRequest, { usage_caps: { pause_fleet_7d: 50 } })).toEqual([
      { path: 'usage_caps', keys: ['pause_fleet_7d'] },
    ]);
  });

  it('every route body and query can be walked', () => {
    for (const r of API_ROUTES as readonly ApiRoute[]) {
      if ('body' in r && r.body) expect(() => unknownKeys(r.body as z.ZodType, {})).not.toThrow();
      if ('query' in r && r.query) expect(() => unknownKeys(r.query as z.ZodType, {})).not.toThrow();
    }
  });
});
