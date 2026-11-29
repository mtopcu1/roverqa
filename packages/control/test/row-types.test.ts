import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/db/migrate.js';
import { renderRowTypes } from '../src/store/row-schema.js';
import { upsert } from '../src/store/rows.js';

describe('row types', () => {
  it('row-types.gen.ts matches the migrated schema (run `pnpm --filter @roverqa/control gen:rows` after a migration)', () => {
    const db = openDb(':memory:');
    migrate(db);
    const committed = readFileSync(new URL('../src/store/row-types.gen.ts', import.meta.url), 'utf8');
    expect(committed).toBe(renderRowTypes(db));
  });
});

describe('upsert', () => {
  it('takes only known tables and their columns (checked by tsc)', () => {
    const db = openDb(':memory:');
    migrate(db);
    upsert(db, 'settings', { key: 'k', value_json: '"v"', updated_at: '2026-11-29T00:00:00.000Z' });
    // @ts-expect-error no such column on settings
    expect(() => upsert(db, 'settings', { key: 'k', valeu: '"v"' })).toThrow();
    // @ts-expect-error no such table
    expect(() => upsert(db, 'setting', { key: 'k' })).toThrow();
  });
});
