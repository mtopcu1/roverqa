// Property tests for parsing untrusted frames: whatever arrives on the agent or host WebSocket, `Schema.parse(
// JSON.parse(raw))` (what control, the agent and the supervisor do with each frame) either returns a message or throws
// one of the two errors their handlers expect, a SyntaxError or a ZodError. Never a TypeError, a RangeError or a hang.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ZodError, type z } from 'zod';
import { AgentMessage, ControlMessage, HostControlMessage, HostMessage, PROTOCOL_VERSION } from '../src/index.js';
import { fuzz } from './helpers/fuzz.js';

const SCHEMAS = { AgentMessage, ControlMessage, HostMessage, HostControlMessage } as const;

/** Every `type` a discriminated union knows. */
function types(schema: z.ZodType): string[] {
  const options = (schema as unknown as { options: { shape: { type: { value: string } } }[] }).options;
  return options.map((o) => o.shape.type.value);
}

/** Outcome of parsing one raw frame: `ok`, or the class of the error it threw. */
function parseFrame(schema: z.ZodType, raw: string): 'ok' | 'syntax' | 'zod' {
  try {
    schema.parse(JSON.parse(raw));
    return 'ok';
  } catch (e) {
    if (e instanceof SyntaxError) return 'syntax';
    if (e instanceof ZodError) return 'zod';
    throw e;
  }
}

/** Something shaped like a frame: the envelope's fields (sometimes wrong), a known type, any payload. */
const frameish = (schema: z.ZodType) =>
  fc.record(
    {
      v: fc.oneof(fc.constant(PROTOCOL_VERSION), fc.anything()),
      id: fc.oneof(fc.string(), fc.anything()),
      ts: fc.oneof(
        fc.date({ noInvalidDate: true }).map((d) => d.toISOString()),
        fc.anything(),
      ),
      type: fc.oneof(fc.constantFrom(...types(schema)), fc.string()),
      payload: fc.oneof(fc.object(), fc.anything(), fc.dictionary(fc.string(), fc.oneof(fc.string(), fc.integer(), fc.constant(null)))),
      seq: fc.oneof(fc.nat(), fc.anything()),
    },
    { requiredKeys: ['type'] },
  );

/** Deeply nested arrays or objects, as text (a parser that recurses runs out of stack on these). */
const deep = fc
  .tuple(fc.integer({ min: 1, max: 20_000 }), fc.boolean())
  .map(([n, arr]) => (arr ? `${'['.repeat(n)}${']'.repeat(n)}` : `${'{"a":'.repeat(n)}1${'}'.repeat(n)}`));

describe.each(Object.entries(SCHEMAS))('%s.parse(JSON.parse(raw)) (property)', (_name, schema) => {
  it('rejects any string with a SyntaxError or a ZodError', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.string({ unit: 'binary' }), fc.json(), deep), (raw) => {
        expect(['ok', 'syntax', 'zod']).toContain(parseFrame(schema, raw));
      }),
      fuzz(),
    );
  });

  it('rejects any frame-shaped value with a ZodError, or returns a message of a known type', () => {
    const known = new Set(types(schema));
    fc.assert(
      fc.property(frameish(schema), (frame) => {
        const raw = JSON.stringify(frame);
        const out = parseFrame(schema, raw);
        expect(out).not.toBe('syntax');
        if (out === 'ok') expect(known.has((schema.parse(JSON.parse(raw)) as { type: string }).type)).toBe(true);
      }),
      fuzz(),
    );
  });
});
