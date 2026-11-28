// Counts SQL statement executions (get/all/run/iterate) on one database while `fn` runs. It patches the shared
// better-sqlite3 Statement prototype, so it also counts statements prepared earlier or held in a cache.
import type { Db } from '../../src/db/migrate.js';

export interface SqlCount<T> {
  result: T;
  /** Executions, in order: the statement's SQL text. */
  statements: string[];
  /** Rows the statements returned (`get` counts 1 when it found a row; `iterate` counts rows consumed). */
  rows: number;
}

const METHODS = ['get', 'all', 'run', 'iterate'] as const;

export function countSql<T>(db: Db, fn: () => T): SqlCount<T> {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as Record<string, (...a: unknown[]) => unknown>;
  const saved = METHODS.map((m) => [m, proto[m]!] as const);
  const statements: string[] = [];
  let rows = 0;
  for (const [m, orig] of saved) {
    proto[m] = function (this: { source: string; database: Db }, ...args: unknown[]) {
      const mine = this.database === db;
      if (mine) statements.push(this.source);
      const out = orig.apply(this, args);
      if (!mine) return out;
      if (m === 'all') rows += (out as unknown[]).length;
      else if (m === 'get' && out !== undefined) rows += 1;
      else if (m === 'iterate') {
        return (function* () {
          for (const r of out as Iterable<unknown>) {
            rows += 1;
            yield r;
          }
        })();
      }
      return out;
    };
  }
  try {
    const result = fn();
    return {
      result,
      statements,
      get rows() {
        return rows;
      },
    };
  } finally {
    for (const [m, orig] of saved) proto[m] = orig;
  }
}
