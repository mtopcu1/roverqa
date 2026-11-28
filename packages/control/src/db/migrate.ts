// Applies migrations/*.sql in name order, each once, inside a transaction. A pending file that sorts before an
// applied one is refused unless it is marked `-- order-independent`. sqlite-vec is loaded first because the
// schema has vec0 tables.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { errorMessage } from '@roverqa/shared';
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

/** A migration that failed: its transaction rolled back, so the database is as it was before it. */
export class MigrationError extends Error {
  override name = 'MigrationError';
  constructor(
    readonly file: string,
    readonly dbPath: string,
    override readonly cause: unknown,
  ) {
    super(`migration ${file} failed on ${dbPath}: ${errorMessage(cause)}`);
  }
}

/** A migration that may run after later-numbered ones: its leading comment has a `-- order-independent` line. */
function orderIndependent(dir: string, file: string): boolean {
  for (const line of readFileSync(`${dir}/${file}`, 'utf8').split('\n')) {
    if (/^--\s*order-independent\b/i.test(line.trim())) return true;
    if (line.trim() !== '' && !line.trim().startsWith('--')) return false;
  }
  return false;
}

type MigrateLog = (level: 'info' | 'warn', msg: string, extra?: Record<string, unknown>) => void;

/** Apply pending migrations. Returns the names that were applied. A failing one throws MigrationError. */
export function migrate(db: Db, dir: string = MIGRATIONS_DIR, log: MigrateLog = () => {}): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const done = new Set((db.prepare('SELECT name FROM schema_migrations').all() as { name: string }[]).map((r) => r.name));
  const files = readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
  const unknown = [...done].filter((n) => !files.includes(n)).sort();
  if (unknown.length > 0)
    log('warn', 'the database is from a newer Rover QA: it has migrations this image does not know', {
      unknown,
      fix: 'run the newer image again, or restore a backup made before the upgrade',
    });
  // A pending file that sorts before an applied one would run in a different order here than on a fresh database
  // (a late-merged migration with an old number). Refuse, unless the file says its order does not matter.
  const last = [...done].sort().at(-1);
  const early = files.filter((f) => !done.has(f) && last !== undefined && f < last && !orderIndependent(dir, f));
  if (early.length > 0)
    throw new MigrationError(
      early[0]!,
      db.name,
      new Error(
        `it sorts before ${last}, which this database already applied, so it would run out of order (pending: ${early.join(', ')}). ` +
          'Give it a number after the highest migration, or start it with "-- order-independent: <why>" if it touches nothing a later migration does',
      ),
    );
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
      const run = db.transaction(() => {
        // Only what this migration breaks: rows that were already orphaned before it don't block startup.
        const before = new Set(fkViolations(db).map(fkKey));
        db.exec(sql);
        const broken = fkViolations(db).filter((v) => !before.has(fkKey(v)));
        if (broken.length > 0) {
          const first = broken[0]!;
          throw new Error(`migration ${f} leaves ${broken.length} broken foreign key(s), e.g. ${first.table} → ${first.parent}`);
        }
        db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, new Date().toISOString());
      });
      try {
        run();
      } catch (e) {
        throw new MigrationError(f, db.name, e);
      }
      applied.push(f);
    }
  } finally {
    db.pragma(`foreign_keys = ${fk ? 'ON' : 'OFF'}`);
  }
  if (applied.length > 0) log('info', 'migrations applied', { names: applied });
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
