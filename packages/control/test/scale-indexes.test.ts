// Queries that run per tick or per request look rows up through an index, not by scanning all history.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Db, migrate, openDb } from '../src/db/migrate.js';

let db: Db;
beforeAll(() => {
  db = openDb(':memory:');
  migrate(db);
});
afterAll(() => db.close());

const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join('\n');

describe('history lookups use an index', () => {
  it.each([
    ['steps of a run (run metrics, run report)', "SELECT COUNT(*) FROM steps WHERE run_id = 'r'", 'steps_run'],
    [
      'observations of a session (steering metrics, run report)',
      "SELECT COUNT(*) FROM observations WHERE session_id IN ('a', 'b')",
      'observations_session',
    ],
    ['usage of a job (run metrics, caps)', "SELECT COUNT(*) FROM usage_records WHERE job_id = 'j'", 'usage_job'],
    [
      'findings of a session (run report)',
      "SELECT COUNT(*) FROM findings WHERE reported_session_id IN ('a', 'b')",
      'findings_reported_session',
    ],
  ])('%s', (_name, sql, index) => {
    const p = plan(sql);
    expect(p).toContain(index);
    expect(p).not.toMatch(/^SCAN \w+$/m);
  });
});
