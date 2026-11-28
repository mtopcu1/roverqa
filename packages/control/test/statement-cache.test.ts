// Prepared statements are cached per connection: the same SQL text is prepared once, a statement that is still
// iterating is never handed out twice, and the cache stays bounded.
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cacheStatements, type Db, migrate, openDb } from '../src/db/migrate.js';
import { all, one } from '../src/store/rows.js';

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
});
afterEach(() => db.close());

describe('statement cache', () => {
  it('prepares the same SQL once', () => {
    const sql = 'SELECT * FROM jobs WHERE id = ?';
    expect(db.prepare(sql)).toBe(db.prepare(sql));
  });

  it('one/all go through the cache', () => {
    const d = new Database(':memory:');
    const raw = d.prepare.bind(d);
    let prepared = 0;
    d.prepare = ((sql: string) => {
      prepared++;
      return raw(sql);
    }) as Db['prepare'];
    cacheStatements(d);
    d.exec('CREATE TABLE t (x INTEGER)');
    one(d, 'SELECT COUNT(*) AS n FROM t');
    one(d, 'SELECT COUNT(*) AS n FROM t');
    all(d, 'SELECT x FROM t');
    all(d, 'SELECT x FROM t');
    expect(prepared).toBe(2);
    d.close();
  });

  it('hands out a fresh statement while the cached one is iterating', () => {
    db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1), (2), (3)');
    const sql = 'SELECT x FROM t ORDER BY x';
    const seen: number[] = [];
    for (const r of db.prepare(sql).iterate() as Iterable<{ x: number }>) {
      const inner = db.prepare(sql);
      seen.push(r.x, (inner.all() as { x: number }[]).length);
    }
    expect(seen).toEqual([1, 3, 2, 3, 3, 3]);
  });

  it('stays bounded', () => {
    const small = cacheStatements(new Database(':memory:'), 3);
    const first = small.prepare('SELECT 1');
    for (let i = 2; i <= 5; i++) small.prepare(`SELECT ${i}`);
    expect(small.prepare('SELECT 1')).not.toBe(first);
    small.close();
  });
});
