// Counts SQL statement executions (get/all/run/iterate) on one database while `fn` runs. It patches the shared
// better-sqlite3 Statement prototype, so it also counts statements prepared earlier or held in a cache.
import type { Db } from '../../src/db/migrate.js';

export interface SqlCount<T> {
  result: T;
  /** Executions, in order: the statement's SQL text. */
  statements: string[];
}

const METHODS = ['get', 'all', 'run', 'iterate'] as const;

export function countSql<T>(db: Db, fn: () => T): SqlCount<T> {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as Record<string, (...a: unknown[]) => unknown>;
  const saved = METHODS.map((m) => [m, proto[m]!] as const);
  const statements: string[] = [];
  for (const [m, orig] of saved) {
    proto[m] = function (this: { source: string; database: Db }, ...args: unknown[]) {
      if (this.database === db) statements.push(this.source);
      return orig.apply(this, args);
    };
  }
  try {
    return { result: fn(), statements };
  } finally {
    for (const [m, orig] of saved) proto[m] = orig;
  }
}
