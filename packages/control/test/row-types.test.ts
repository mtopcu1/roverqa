import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/db/migrate.js';
import { renderRowTypes } from '../src/store/row-schema.js';

describe('row types', () => {
  it('row-types.gen.ts matches the migrated schema (run `pnpm --filter @roverqa/control gen:rows` after a migration)', () => {
    const db = openDb(':memory:');
    migrate(db);
    const committed = readFileSync(new URL('../src/store/row-types.gen.ts', import.meta.url), 'utf8');
    expect(committed).toBe(renderRowTypes(db));
  });
});
