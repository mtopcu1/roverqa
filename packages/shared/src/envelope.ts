// The frame envelope both WebSocket protocols share (agent ↔ control in protocol.ts, supervisor ↔ control in
// host-protocol.ts): a protocol version, a frame id, a timestamp, the frame type and its payload.
import { z } from 'zod';
import { Timestamp } from './common.js';

/** The envelope fields and a frame-schema builder for one protocol version. */
export function frameEnvelope<V extends number>(version: V) {
  const base = { v: z.literal(version), id: z.string().min(1), ts: Timestamp };
  return {
    base,
    /** The schema of one frame type: the envelope plus `type` and `payload`. */
    message<T extends string, P extends z.ZodType>(type: T, payload: P) {
      return z.object({ ...base, type: z.literal(type), payload });
    },
  };
}

/** The payload of frame type `T` in a frame union `M`. */
export type FramePayload<M extends { type: string; payload: unknown }, T extends M['type']> = Extract<M, { type: T }>['payload'];
