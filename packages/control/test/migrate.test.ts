import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate, openDb } from '../src/db/migrate.js';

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

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A migrations dir with only the files a DB created before 0012_visible_pipeline had. */
function oldMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), 'roverqa-mig-'));
  dirs.push(dir);
  for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0012_'))
    copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  return dir;
}

describe('upgrades that rebuild tables', () => {
  it('upgrading through 0012_visible_pipeline keeps a database that has a duplicate finding', () => {
    const db = openDb(':memory:');
    migrate(db, oldMigrations());
    const now = '2026-11-20T10:00:00.000Z';
    db.prepare("INSERT INTO projects (id, name, config_json, created_at) VALUES ('prj_a', 'A', '{}', ?)").run(now);
    db.prepare("INSERT INTO agents (id, name, platform, version, status, created_at) VALUES ('agt_a', 'a', 'linux', '1', 'online', ?)").run(
      now,
    );
    db.prepare(
      "INSERT INTO jobs (id, project_id, kind, persona_id, status, created_at) VALUES ('job_a', 'prj_a', 'discovery', 'per_a', 'completed', ?)",
    ).run(now);
    db.prepare(
      "INSERT INTO sessions (id, job_id, agent_id, idx, environment_json, started_at) VALUES ('ses_a', 'job_a', 'agt_a', 0, '{}', ?)",
    ).run(now);
    const ins = db.prepare(
      `INSERT INTO findings (id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, reported_step_id,
       reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, updated_at)
     VALUES (?, 'prj_a', ?, 't', 'S3', 'e', 'a', 's', 'q', 'stp_a', 'ses_a', ?, 'k', ?, '[]', ?)`,
    );
    ins.run('fnd_head', 'filed', now, null, now);
    ins.run('fnd_dup', 'duplicate', now, 'fnd_head', now);
    expect(db.pragma('foreign_key_check')).toEqual([]);

    // Startup on the new version: apply the pending migrations.
    expect(() => migrate(db)).not.toThrow();
    expect(db.prepare("SELECT duplicate_of FROM findings WHERE id = 'fnd_dup'").get()).toEqual({ duplicate_of: 'fnd_head' });
  });

  it('a migration that leaves a broken foreign key still fails and is rolled back', () => {
    const db = openDb(':memory:');
    const dir = oldMigrations();
    migrate(db, dir);
    writeFileSync(
      join(dir, '0011_zz_broken.sql'),
      "INSERT INTO agent_outbox (agent_id, seq, type, message_json, created_at) VALUES ('agt_missing', 1, 'job.stop', '{}', 'x');",
    );
    expect(() => migrate(db, dir)).toThrow(/foreign key/i);
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_outbox').get()).toEqual({ n: 0 });
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});

describe('rows orphaned before an upgrade', () => {
  it('do not block later migrations', () => {
    const db = openDb(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-mig-'));
    for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0012_'))
      copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    migrate(db, dir);
    db.pragma('foreign_keys = OFF');
    db.prepare(
      "INSERT INTO agent_outbox (agent_id, seq, type, message_json, created_at) VALUES ('agt_gone', 1, 'job.stop', '{}', 'x')",
    ).run();
    db.pragma('foreign_keys = ON');
    expect(migrate(db).length).toBeGreaterThan(0);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('a pending migration that sorts before an applied one', () => {
  function dirWith(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-mig-'));
    dirs.push(dir);
    for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
    return dir;
  }

  it('is refused, naming the file, and nothing is applied', () => {
    const db = openDb(':memory:');
    const dir = dirWith({ '0001_a.sql': 'CREATE TABLE a (x);', '0003_c.sql': 'CREATE TABLE c (x);' });
    migrate(db, dir);
    writeFileSync(join(dir, '0002_b.sql'), 'CREATE TABLE b (x);');
    writeFileSync(join(dir, '0004_d.sql'), 'CREATE TABLE d (x);');
    expect(() => migrate(db, dir)).toThrow(/0002_b\.sql.*0003_c\.sql/);
    expect(tables(db)).not.toContain('b');
    expect(tables(db)).not.toContain('d');
  });

  it('runs when the file says it is order-independent', () => {
    const db = openDb(':memory:');
    const dir = dirWith({ '0001_a.sql': 'CREATE TABLE a (x);', '0003_c.sql': 'CREATE TABLE c (x);' });
    migrate(db, dir);
    writeFileSync(join(dir, '0002_b.sql'), '-- order-independent: only adds table b.\nCREATE TABLE b (x);');
    expect(migrate(db, dir)).toEqual(['0002_b.sql']);
  });

  it('the shipped migrations that share a number upgrade in either order', () => {
    const shared = readdirSync(MIGRATIONS_DIR).filter(
      (f, _, all) => f.endsWith('.sql') && all.filter((g) => g.slice(0, 4) === f.slice(0, 4)).length > 1,
    );
    expect(shared.length).toBeGreaterThan(0);
    for (const late of shared) {
      const dir = mkdtempSync(join(tmpdir(), 'roverqa-mig-'));
      dirs.push(dir);
      for (const f of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f <= late && f !== late))
        copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
      // A database that ran the sibling(s) after `late` but not `late` itself (it was merged later).
      for (const f of shared.filter((g) => g.slice(0, 4) === late.slice(0, 4) && g > late))
        copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
      const db = openDb(':memory:');
      migrate(db, dir);
      expect(() => migrate(db), late).not.toThrow();
      db.close();
    }
  });
});
