// Generated ids: `<prefix>_<26-char ULID>` (decisions D6, D7), the same in every package.
// Randomness comes from Web Crypto, so this file stays safe for the browser bundle.
import { ID_PREFIX, type IdKind } from './common.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 26-char ULID: 10 chars of millisecond time, then 16 random chars, Crockford base32. Sorts by time. */
export function ulid(nowMs: number = Date.now()): string {
  let t = nowMs;
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = '';
  for (const b of globalThis.crypto.getRandomValues(new Uint8Array(16))) rand += CROCKFORD[b % 32];
  return time + rand;
}

export function newId(kind: IdKind, nowMs?: number): string {
  return `${ID_PREFIX[kind]}_${ulid(nowMs)}`;
}
