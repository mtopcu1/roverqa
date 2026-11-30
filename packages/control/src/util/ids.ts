// Id generation. Ids are `<prefix>_<suffix>` (decision D6). Random ids come from the shared ULID generator;
// derived map ids are content hashes so a full rebuild produces the same ids as the incremental path.
import { createHash } from 'node:crypto';
import { ID_PREFIX, type IdKind } from '@roverqa/shared';

export { newId, ulid } from '@roverqa/shared';

/** Deterministic id from content parts (derived rows). */
export function hashId(kind: IdKind, ...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
  return `${ID_PREFIX[kind]}_${h}`;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
