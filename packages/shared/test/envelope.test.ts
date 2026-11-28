import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { AgentMessage, HOST_PROTOCOL_VERSION, HostMessage, hostFrame, PROTOCOL_VERSION } from '../src/index.js';

const now = new Date('2026-11-28T10:00:00.000Z');

describe('frame envelope', () => {
  it('both protocols take the same envelope fields', () => {
    for (const [schema, v, frame] of [
      [HostMessage, HOST_PROTOCOL_VERSION, { type: 'log', payload: { level: 'info', message: 'hi' } }],
      [AgentMessage, PROTOCOL_VERSION, { type: 'ack', payload: { up_to_seq: 0 } }],
    ] as const) {
      expect(schema.safeParse({ v, id: 'f1', ts: now.toISOString(), ...frame }).success).toBe(true);
      expect(schema.safeParse({ v, id: '', ts: now.toISOString(), ...frame }).success).toBe(false);
      expect(schema.safeParse({ v, id: 'f1', ...frame }).success).toBe(false);
    }
  });
});

describe('hostFrame', () => {
  it('builds a checked supervisor frame', () => {
    const f = hostFrame('log', { level: 'warn', message: 'disk low' }, 'f1', now);
    expect(f).toEqual({
      v: HOST_PROTOCOL_VERSION,
      id: 'f1',
      ts: now.toISOString(),
      type: 'log',
      payload: { level: 'warn', message: 'disk low' },
    });
  });

  it('refuses a bad frame at the sender', () => {
    // The payload type is checked at compile time; a cast payload is still checked at run time.
    expect(() => hostFrame('log', { level: 'loud', message: 'x' } as never, 'f1', now)).toThrow(ZodError);
    // @ts-expect-error: an unknown frame type does not compile.
    expect(() => hostFrame('host.typo', {}, 'f1', now)).toThrow(ZodError);
  });
});
