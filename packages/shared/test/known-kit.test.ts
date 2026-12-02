// The contract test kit: what other packages run on their own records to prove that no field is nullable (I1), that an
// unknown never turns into a value on the way through a schema (I2), that a consumer passes an unknown on with its
// first cause (I3), and that no code branches on the detail text (I4).
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  branchesOnDetail,
  fieldProblems,
  Known,
  keepsFirstCause,
  known,
  passOn,
  Unknown,
  unknown,
  unknownProblems,
} from '../src/model/known.js';

const rules = (schema: z.ZodType, opts?: Parameters<typeof fieldProblems>[1]) =>
  fieldProblems(schema, opts).map((p) => `${p.path}: ${p.rule}`);

describe('the kit walks any schema and fails on a nullable field (I1)', () => {
  it('a record of required, optional and Known fields has no problem', () => {
    const Clean = z.object({
      id: z.string(),
      said: z.string().optional(),
      located: Known(z.boolean()),
      steps: z.array(z.object({ step: z.number().int(), element: Known(z.string()).optional() })),
      end: z.discriminatedUnion('type', [
        z.object({ type: z.literal('completed') }),
        z.object({ type: z.literal('stopped'), why: Unknown }),
      ]),
    });
    expect(fieldProblems(Clean)).toEqual([]);
    expect(fieldProblems(Unknown)).toEqual([]);
  });

  it('finds a nullable field wherever it sits', () => {
    const Bad = z.object({
      top: z.string().nullable(),
      nested: z.object({ deep: z.number().nullable().optional() }),
      list: z.array(z.object({ item: z.string().nullish() })),
      pair: z.tuple([z.string(), z.boolean().nullable()]),
      map: z.record(z.string(), z.number().nullable()),
      choice: z.union([z.string(), z.null()]),
      literal: z.literal([1, null]),
      tagged: z.discriminatedUnion('type', [
        z.object({ type: z.literal('a'), x: z.string().nullable() }),
        z.object({ type: z.literal('b') }),
      ]),
      both: z.intersection(z.object({ a: z.string().nullable() }), z.object({ b: z.string() })),
      lazy: z.lazy(() => z.object({ inner: z.string().nullable() })),
      piped: z.string().nullable().pipe(z.string().nullable()),
      known: Known(z.string().nullable()),
    });
    expect(rules(Bad)).toEqual([
      'top: nullable',
      'nested.deep: nullable',
      'list[].item: nullable',
      'pair[1]: nullable',
      'map{}: nullable',
      'choice: nullable',
      'literal: nullable',
      'tagged.x: nullable',
      'both.a: nullable',
      'lazy.inner: nullable',
      'piped: nullable',
      'known.value: nullable',
    ]);
  });

  it('finds a field that turns a missing value into a value (I2)', () => {
    const Bad = z.object({
      flag: z.boolean().default(false),
      list: z.array(z.string()).prefault([]),
      count: z.number().catch(0),
      nested: z.object({ inner: z.string().default('') }),
    });
    expect(rules(Bad)).toEqual(['flag: default', 'list: default', 'count: default', 'nested.inner: default']);
  });

  it('a field of any shape can hold null, so it is a problem unless the caller names it as opaque', () => {
    const Rejected = z.object({ kind: z.string(), raw: z.unknown(), extra: z.any() });
    expect(rules(Rejected)).toEqual(['raw: untyped', 'extra: untyped']);
    expect(rules(Rejected, { opaque: ['raw', 'extra'] })).toEqual([]);
  });

  it('a schema that refers to itself is walked once', () => {
    const Tree: z.ZodType = z.object({
      name: z.string().nullable(),
      get children() {
        return z.array(Tree);
      },
    });
    expect(rules(Tree)).toEqual(['name: nullable']);
  });
});

describe('the kit proves that an unknown survives a schema unchanged (I2)', () => {
  const Record = z.object({
    id: z.string(),
    located: Known(z.boolean()),
    target: z.object({ element: Known(z.string()).optional() }),
    steps: z.array(z.object({ found: Known(z.number()) })),
  });
  const sample = {
    id: 'r1',
    located: known(true, 0.9, 'reader'),
    target: { element: known('e1', 0.8, 'reader') },
    steps: [{ found: known(3, 1, 'reader') }, { found: unknown('not_read') }],
  };

  it('a sound record has no problem', () => {
    expect(unknownProblems(Record, sample)).toEqual([]);
  });

  it('a sample the schema does not accept is itself a problem, so a wrong sample cannot pass by accident', () => {
    expect(unknownProblems(Record, { ...sample, id: 7 }).map((p) => p.rule)).toEqual(['sample_invalid']);
  });

  it('a sample without any Known field proves nothing and says so', () => {
    expect(unknownProblems(z.object({ id: z.string() }), { id: 'r1' }).map((p) => p.rule)).toEqual(['no_known_field']);
  });

  it('finds a schema that rewrites an unknown into a value', () => {
    const Lossy = z.object({
      located: Known(z.boolean()).transform((k) =>
        k.known ? k : { known: true as const, value: false, confidence: 0, source: 'default' },
      ),
    });
    expect(unknownProblems(Lossy, { located: known(true, 1, 'reader') })).toEqual([
      { path: 'located', rule: 'unknown_changed', problem: expect.stringContaining('came out different') },
    ]);
  });

  it('finds a schema that falls back when the field is an unknown', () => {
    const Fallback = z.object({ located: Known(z.boolean()).catch(known(false, 0, 'default')), n: Known(z.number()) });
    const problems = unknownProblems(Fallback, { located: known(true, 1, 'reader'), n: known(1, 1, 'reader') });
    expect(problems.map((p) => `${p.path}: ${p.rule}`)).toContain('located: missing_filled');
  });

  it('finds a schema that refuses an unknown where it takes a known value', () => {
    const Refusing = z.object({ located: Known(z.boolean()).refine((k) => k.known, 'must be known') });
    expect(unknownProblems(Refusing, { located: known(true, 1, 'reader') }).map((p) => `${p.path}: ${p.rule}`)).toEqual([
      'located: unknown_refused',
    ]);
  });

  it('finds a schema that fills in a missing Known field', () => {
    const Filling = z.object({ located: Known(z.boolean()).default(known(false, 1, 'default')) });
    expect(unknownProblems(Filling, { located: known(true, 1, 'reader') }).map((p) => `${p.path}: ${p.rule}`)).toEqual([
      'located: missing_filled',
    ]);
    const Dropping = z.object({ located: Known(z.boolean()).optional() });
    expect(unknownProblems(Dropping, { located: known(true, 1, 'reader') })).toEqual([]);
  });
});

describe('the kit proves that a consumer passes an unknown on with its first cause (I3)', () => {
  const first = unknown('not_read', 'the reader failed on this frame');

  it('the same unknown, or one passed on from it, keeps the cause', () => {
    expect(keepsFirstCause(first, first)).toBe(true);
    expect(keepsFirstCause(passOn(first, 'evidence_missing'), first)).toBe(true);
    expect(keepsFirstCause(passOn(passOn(first, 'evidence_missing'), 'not_applicable'), first)).toBe(true);
  });

  it('a fresh unknown without the cause, another cause, or a known value does not', () => {
    expect(keepsFirstCause(unknown('evidence_missing'), first)).toBe(false);
    expect(keepsFirstCause(passOn(unknown('ambiguous'), 'evidence_missing'), first)).toBe(false);
    expect(keepsFirstCause(known(false, 1, 'default'), first)).toBe(false);
  });

  it('an answer that only nests the unknown somewhere inside counts when it is an unknown-shaped record', () => {
    const judgement = { result: 'unknown', ...passOn(first, 'evidence_missing') };
    expect(keepsFirstCause(judgement, first)).toBe(true);
    expect(keepsFirstCause({ result: 'clear', confidence: 1 }, first)).toBe(false);
  });
});

describe('the kit proves that no code branches on the detail text (I4)', () => {
  const input = { located: unknown('ambiguous', 'timeout while reading'), other: { found: known(1, 1, 'reader') } };

  it('a consumer that reads only the reason does not branch on it', () => {
    const byReason = (r: typeof input) => (r.located.known ? 'known' : r.located.reason);
    expect(branchesOnDetail(byReason, input)).toBe(false);
  });

  it('a consumer that passes the detail through for people does not branch on it', () => {
    const passThrough = (r: typeof input) => ({ shown: r.located });
    expect(branchesOnDetail(passThrough, input)).toBe(false);
  });

  it('a consumer that decides by the detail text does', () => {
    const byDetail = (r: typeof input) => (!r.located.known && r.located.detail?.includes('timeout') ? 'retry' : 'stop');
    expect(branchesOnDetail(byDetail, input)).toBe(true);
    const byPresence = (r: typeof input) => (!r.located.known && r.located.detail ? 'explained' : 'bare');
    expect(branchesOnDetail(byPresence, input)).toBe(true);
  });

  it('an input without any detail proves nothing, so the kit refuses it', () => {
    expect(() => branchesOnDetail((r: unknown) => r, { located: unknown('ambiguous') })).toThrow(/detail/);
  });
});
