// Id generation. Ids are `<prefix>_<suffix>` (decision D6). Random ids use a ULID-style suffix (time-sortable);
// derived map ids are content hashes so a full rebuild produces the same ids as the incremental path.
import { createHash, randomBytes } from 'node:crypto';
import { ID_PREFIX, type IdKind } from '@roverqa/shared';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 26-char ULID: 48-bit ms timestamp + 80 random bits, Crockford base32. */
export function ulid(nowMs: number = Date.now()): string {
  let t = nowMs;
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rnd = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[rnd[i]! % 32];
  return time + rand;
}

export function newId(kind: IdKind, nowMs?: number): string {
  return `${ID_PREFIX[kind]}_${ulid(nowMs)}`;
}

/** Deterministic id from content parts (derived rows). */
export function hashId(kind: IdKind, ...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
  return `${ID_PREFIX[kind]}_${h}`;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
