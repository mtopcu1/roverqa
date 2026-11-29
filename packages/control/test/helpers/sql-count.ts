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

/** Starts counting statements on `db`; `stop()` restores the prototype and returns what ran. */
function startCount(db: Db): { statements: string[]; rows: () => number; stop: () => void } {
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
  return {
    statements,
    rows: () => rows,
    stop: () => {
      for (const [m, orig] of saved) proto[m] = orig;
    },
  };
}

export function countSql<T>(db: Db, fn: () => T): SqlCount<T> {
  const c = startCount(db);
  try {
    const result = fn();
    return {
      result,
      statements: c.statements,
      get rows() {
        return c.rows();
      },
    };
  } finally {
    c.stop();
  }
}

/** `countSql` for an async `fn`: counts every statement on `db` until its promise settles. */
export async function countSqlAsync<T>(db: Db, fn: () => Promise<T>): Promise<SqlCount<T>> {
  const c = startCount(db);
  try {
    const result = await fn();
    return {
      result,
      statements: c.statements,
      get rows() {
        return c.rows();
      },
    };
  } finally {
    c.stop();
  }
}
