import { describe, expect, it } from 'vitest';
import { migrate, openDb } from '../src/db/migrate.js';

const tables = (db: ReturnType<typeof openDb>) =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe('migrations', () => {
  it('apply to an empty database and are idempotent', () => {
    const db = openDb(':memory:');
    const applied = migrate(db);
    expect(applied).toContain('0001_init.sql');
    expect(migrate(db)).toEqual([]);
    const t = tables(db);
    for (const name of [
      'projects',
      'agents',
      'agent_outbox',
      'runs',
      'jobs',
      'sessions',
      'steps',
      'blobs',
      'observations',
      'corrections',
      'derivations',
      'screens',
      'screen_members',
      'transitions',
      'flows',
      'uncertain_pairs',
      'findings',
      'finding_events',
      'repro_attempts',
      'repro_layer_jobs',
      'claims',
      'usage_records',
      'account_limit_samples',
      'vec_observations',
      'vec_flow_intents',
      'vec_findings',
    ]) {
      expect(t, name).toContain(name);
    }
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('supports nearest-neighbour search on observation embeddings', () => {
    const db = openDb(':memory:');
    migrate(db);
    const vec = (hot: number) => {
      const v = new Float32Array(384);
      v[hot] = 1;
      return v;
    };
    const ins = db.prepare('INSERT INTO vec_observations (rowid, project_id, embedding) VALUES (?, ?, ?)');
    ins.run(1n, 'prj_demo1', vec(0));
    ins.run(2n, 'prj_demo1', vec(1));
    ins.run(3n, 'prj_other', vec(0));
    const rows = db
      .prepare('SELECT rowid, distance FROM vec_observations WHERE embedding MATCH ? AND k = 5 AND project_id = ? ORDER BY distance')
      .all(vec(0), 'prj_demo1') as { rowid: number; distance: number }[];
    expect(rows.map((r) => r.rowid)).toEqual([1, 2]);
    expect(rows[0]?.distance).toBeCloseTo(0);
    db.close();
  });
});
