// The TypeScript shape of every table's rows, read from the migrated schema (PRAGMA table_info). `pnpm gen:rows`
// writes the result to row-types.gen.ts; test/row-types.test.ts fails when a migration changed a table and the file
// was not regenerated, so a renamed, added or dropped column shows up as a type error where rows are read.
import type { Db } from '../db/migrate.js';

interface Column {
  name: string;
  type: string;
  notnull: number;
  pk: number;
}

/** SQLite type affinity (https://sqlite.org/datatype3.html §3.1) → TypeScript. */
function tsType(declared: string): string {
  const t = declared.toUpperCase();
  if (t.includes('INT')) return 'number';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'string';
  if (t.includes('BLOB')) return 'Buffer';
  if (t === '') return 'unknown';
  return 'number'; // REAL, FLOAT, DOUBLE, NUMERIC
}

/** Tables the migrations create (not SQLite's own, not sqlite-vec's virtual tables and their storage). */
export function rowTables(db: Db): string[] {
  return (db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all() as { name: string }[])
    .map((r) => r.name)
    .filter((n) => !n.startsWith('sqlite_') && !n.startsWith('vec_'));
}

/** The text of row-types.gen.ts for a migrated database. */
export function renderRowTypes(db: Db): string {
  const out = [
    '// Generated from migrations/*.sql by `pnpm --filter @roverqa/control gen:rows` (src/store/row-schema.ts). Do not edit.',
    '// One interface per table: the row as better-sqlite3 returns it (JSON columns are strings, booleans 0/1).',
    '',
    'export interface TableRows {',
  ];
  for (const table of rowTables(db)) {
    out.push(`  ${table}: {`);
    for (const c of db.prepare(`PRAGMA table_info('${table}')`).all() as Column[]) {
      const nullable = c.notnull === 0 && c.pk === 0;
      out.push(`    ${c.name}: ${tsType(c.type)}${nullable ? ' | null' : ''};`);
    }
    out.push('  };');
  }
  out.push('}', '', '/** The row type of `table`. */', 'export type RowOf<T extends keyof TableRows> = TableRows[T];', '');
  return out.join('\n');
}
