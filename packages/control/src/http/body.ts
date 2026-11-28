// Request body limits (every route): bodies are read with a cap, so no client can make control buffer an unbounded
// body. Unauthenticated routes get the smallest cap; the agent blob upload the largest, after its token is checked.
import type { Context } from 'hono';
import { payloadTooLarge } from '../util/errors.js';

/** Request body limits. Unauthenticated routes (login, host join, health) get the smallest one. */
export const BODY_LIMITS = {
  public: 64 * 1024,
  default: 1024 * 1024,
  /** `PUT /agent/blobs/{sha256}`: checked after the agent token, while the body streams in (handlers.ts). */
  blob: 64 * 1024 * 1024,
} as const;

const mb = (n: number) => (n >= 1024 * 1024 ? `${n / 1024 / 1024} MB` : `${n / 1024} KB`);

/**
 * Read at most `max` bytes of the request body: a declared Content-Length over the limit is refused before anything
 * is read, a chunked body as soon as it passes the limit. Throws 413.
 */
export async function readBody(c: Context, max: number): Promise<Buffer> {
  const declared = Number(c.req.header('content-length') ?? Number.NaN);
  if (declared > max) throw payloadTooLarge(`request body too large: ${mb(declared)} (at most ${mb(max)})`);
  const body = c.req.raw.body;
  if (!body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw payloadTooLarge(`request body too large (at most ${mb(max)})`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}
