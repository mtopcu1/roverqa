// Property tests for parsing untrusted engine payloads, like protocol.fuzz.test.ts does for frames: whatever arrives
// (an `action.fact` or `verify.attempt` frame's payload from an agent, an engine answer over HTTP),
// `Schema.parse(JSON.parse(raw))` returns a value or throws a SyntaxError or a ZodError. Never a TypeError from a
// refinement reading a field that isn't there, a RangeError, or a hang.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ZodError, type z } from 'zod';
import {
  ActionFact,
  EngineError,
  EngineHealth,
  EngineHello,
  EngineHelloResponse,
  EngineSettings,
  Lead,
  VerifyAttempt,
  VerifyPlan,
  VerifyReport,
} from '../src/index.js';
import { engineFixture } from './helpers/engine.js';
import { fuzz } from './helpers/fuzz.js';

type Json = unknown;

const SAMPLES: Record<string, [z.ZodType, () => Json]> = {
  ActionFact: [ActionFact, () => engineFixture('action-fact')],
  Lead: [Lead, () => engineFixture('lead')],
  VerifyPlan: [VerifyPlan, () => engineFixture('verify-plan')],
  VerifyReport: [VerifyReport, () => engineFixture('verify-report')],
  VerifyAttempt: [VerifyAttempt, () => (engineFixture('verify-report') as { attempts: Json[] }).attempts[0]],
  EngineHello: [EngineHello, () => engineFixture('engine-hello')],
  EngineHelloResponse: [EngineHelloResponse, () => engineFixture('engine-hello-response')],
  EngineHealth: [EngineHealth, () => engineFixture('engine-health')],
  EngineError: [EngineError, () => engineFixture('engine-error')],
  EngineSettings: [EngineSettings, () => ({ enabled: true, url: 'https://engine.example.test', token_ref: 'secret:engine-token' })],
};

function parse(schema: z.ZodType, raw: string): 'ok' | 'syntax' | 'zod' {
  try {
    schema.parse(JSON.parse(raw));
    return 'ok';
  } catch (e) {
    if (e instanceof SyntaxError) return 'syntax';
    if (e instanceof ZodError) return 'zod';
    throw e;
  }
}

/** Every path into a JSON value, the root included. */
function paths(v: Json, at: (string | number)[] = []): (string | number)[][] {
  const out = [at];
  // Object.entries covers arrays too, with their indexes as keys.
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) out.push(...paths(x, [...at, k]));
  return out;
}

/** A copy of `v` with the value at `path` replaced, or removed when `next` is undefined. */
function mutate(v: Json, path: (string | number)[], next: Json): Json {
  if (path.length === 0) return next;
  const copy = structuredClone(v) as Record<string | number, Json>;
  let node = copy;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string | number, Json>;
  const last = path[path.length - 1] as string | number;
  if (next === undefined) delete node[last];
  else node[last] = next;
  return copy;
}

describe.each(Object.entries(SAMPLES))('%s.parse(JSON.parse(raw)) (property)', (_name, [schema, sample]) => {
  it('the sample parses', () => {
    expect(parse(schema, JSON.stringify(sample()))).toBe('ok');
  });

  it('rejects any string with a SyntaxError or a ZodError', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.json()), (raw) => {
        expect(['ok', 'syntax', 'zod']).toContain(parse(schema, raw));
      }),
      fuzz(),
    );
  });

  it('a sample with any one field changed or dropped parses or throws a ZodError', () => {
    const base = sample();
    const all = paths(base);
    fc.assert(
      fc.property(fc.constantFrom(...all), fc.oneof(fc.constant(undefined), fc.constant(null), fc.jsonValue()), (path, next) => {
        expect(['ok', 'zod']).toContain(parse(schema, JSON.stringify(mutate(base, path, next)) ?? 'null'));
      }),
      fuzz(),
    );
  });
});
