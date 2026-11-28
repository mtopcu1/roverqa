// Applies migrations/*.sql in name order, each once, inside a transaction. sqlite-vec is loaded first because the
// schema has vec0 tables.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

export type Db = Database.Database;

/** Open (or create) a control database with sqlite-vec loaded and WAL on. Use ':memory:' in tests. */
export function openDb(path: string): Db {
  const db = new Database(path);
  sqliteVec.load(db);
  if (path !== ':memory:') db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  return cacheStatements(db);
}

/**
 * Cache prepared statements per connection, keyed by SQL text: `db.prepare(sql)` returns the statement prepared
 * earlier for the same text. Preparing cost more CPU than running the statements on control's hot paths.
 * - A cached statement that is still running an `.iterate()` is not handed out again: the caller gets a fresh one.
 * - Least recently used statements beyond `max` are dropped (SQL with a variable number of `?` varies by text).
 * - Callers must not change a statement's mode (`pluck`, `raw`, `expand`, `safeIntegers`): it is shared.
 */
export function cacheStatements(db: Db, max = 1000): Db {
  const prepare = db.prepare.bind(db);
  const cache = new Map<string, Database.Statement>();
  db.prepare = ((sql: string) => {
    const hit = cache.get(sql);
    if (hit && !hit.busy) {
      cache.delete(sql);
      cache.set(sql, hit);
      return hit;
    }
    const stmt = prepare(sql);
    if (!hit) {
      cache.set(sql, stmt);
      if (cache.size > max) cache.delete(cache.keys().next().value!);
    }
    return stmt;
  }) as Db['prepare'];
  return db;
}

/** Apply pending migrations. Returns the names that were applied. */
export function migrate(db: Db, dir: string = MIGRATIONS_DIR): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const done = new Set((db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name));
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const applied: string[] = [];
  // Migrations that rebuild a table (CREATE x_new, copy, DROP x, RENAME) must run with foreign keys off: with them on,
  // DROP TABLE findings fails while rows point at findings (duplicate_of), and the server would never start. SQLite
  // ignores this pragma inside a transaction, so it is set around each one; the keys are checked before the commit.
  const fk = db.pragma('foreign_keys', { simple: true }) as number;
  try {
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = readFileSync(`${dir}/${f}`, 'utf8');
      db.pragma('foreign_keys = OFF');
      db.transaction(() => {
        // Only what this migration breaks: rows that were already orphaned before it don't block startup.
        const before = new Set(fkViolations(db).map(fkKey));
        db.exec(sql);
        const broken = fkViolations(db).filter((v) => !before.has(fkKey(v)));
        if (broken.length > 0) {
          const first = broken[0]!;
          throw new Error(`migration ${f} leaves ${broken.length} broken foreign key(s), e.g. ${first.table} → ${first.parent}`);
        }
        db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, new Date().toISOString());
      })();
      applied.push(f);
    }
  } finally {
    db.pragma(`foreign_keys = ${fk ? 'ON' : 'OFF'}`);
  }
  return applied;
}

interface FkViolation {
  table: string;
  rowid: number | null;
  parent: string;
  fkid: number;
}
const fkViolations = (db: Db) => db.pragma('foreign_key_check') as FkViolation[];
const fkKey = (v: FkViolation) => `${v.table}:${v.rowid}:${v.parent}:${v.fkid}`;
