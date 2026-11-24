// Agent-generated ids (decision D7): `<prefix>_<26 chars>`, time-ordered like a ULID so they sort by creation.
import { randomBytes } from 'node:crypto';
import { ID_PREFIX, type IdKind } from '@roverqa/shared';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function encodeTime(ms: number, len: number): string {
  let out = '';
  let t = ms;
  for (let i = 0; i < len; i++) {
    out = ALPHABET[t % 32] + out;
    t = Math.floor(t / 32);
  }
  return out;
}

/** ULID-style suffix: 10 chars of time + 16 chars of randomness. */
export function ulid(now: number = Date.now()): string {
  const rand = randomBytes(16);
  let r = '';
  for (const b of rand) r += ALPHABET[b % 32];
  return encodeTime(now, 10) + r;
}

export function newId(kind: IdKind): string {
  return `${ID_PREFIX[kind]}_${ulid()}`;
}

export function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}
