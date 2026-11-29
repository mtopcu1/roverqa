// Backfill of the repro cause analysis: findings stored before migration 0008 stay valid and read as
// "not analysed yet", and the backfill picks exactly the confirmed/filed findings that have no analysis.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type Finding, reproLayerState } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate, openDb } from '../src/db/migrate.js';
import { backfillSelection } from '../src/findings/repro-layers.js';
import { findingFromRow } from '../src/store/findings.js';
import { json, one, type RowOf } from '../src/store/rows.js';
import { fixtures } from './helpers/env.js';

describe('migration 0008 keeps old findings valid', () => {
  it('reads a pre-0008 finding as not analysed, with its repro attempts', () => {
    // Migrate to 0007 only, from a copy of the migrations before 0008 (later ones may build on 0008).
    const dir = mkdtempSync(join(tmpdir(), 'rq-mig-'));
    try {
      cpSync(MIGRATIONS_DIR, dir, { recursive: true, filter: (src) => !src.endsWith('.sql') || basename(src) < '0008' });
      const db = openDb(':memory:');
      expect(migrate(db, dir)).not.toContain('0008_repro_layers.sql');

      const f = fixtures().findings.find((x) => x.status === 'filed' && x.repro_attempts.length > 0)!;
      expect(f).toBeDefined();
      db.pragma('foreign_keys = OFF');
      db.prepare(
        `INSERT INTO findings (id, project_id, status, title, severity, expected, actual, reported_steps, symptom_check, screen_id,
           reported_step_id, reported_session_id, reported_at, dedupe_key, duplicate_of, evidence_json, repro_path_json, issue_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        f.id,
        f.project_id,
        f.status,
        f.title,
        f.severity,
        f.expected,
        f.actual,
        f.reported_steps,
        f.symptom_check,
        f.screen_id,
        f.reported_step_id,
        f.reported_session_id,
        f.reported_at,
        f.dedupe_key,
        f.duplicate_of,
        json(f.evidence),
        json(f.repro_path),
        f.issue ? json(f.issue) : null,
        f.updated_at,
      );
      for (const a of f.repro_attempts) {
        db.prepare(
          `INSERT INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, vision_check_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(a.id, f.id, a.job_id, a.started_at, a.ended_at, a.outcome, a.failed_at_step, a.vision_check ? json(a.vision_check) : null);
      }

      // Upgrade: 0008 applies on top of the old rows.
      expect(migrate(db)).toContain('0008_repro_layers.sql');
      const row = one<RowOf<'findings'>>(db, 'SELECT rowid, * FROM findings WHERE id = ?', f.id)!;
      expect(row.repro_analysis_json).toBeNull();
      const old = findingFromRow(db, row);
      expect(old.repro_analysis ?? null).toBeNull();
      expect(reproLayerState(old)).toBe('not_analysed');
      // Old attempts are confirmation attempts and still count.
      expect(old.repro_attempts.map((a) => a.id)).toEqual(f.repro_attempts.map((a) => a.id));
      expect(db.prepare('SELECT DISTINCT purpose FROM repro_attempts').all()).toEqual([{ purpose: 'confirm' }]);
      expect(backfillSelection([old]).start.map((x) => x.id)).toEqual([f.id]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('backfill selection', () => {
  const base = fixtures().findings.find((x) => x.status === 'confirmed')!;
  const done = fixtures().findings.find((x) => x.repro_analysis?.status === 'done')!.repro_analysis!;
  const mk = (id: string, status: Finding['status'], analysis: Finding['repro_analysis'], reported_at: string): Finding => ({
    ...base,
    id,
    status,
    repro_analysis: analysis,
    reported_at,
  });

  it('starts confirmed and filed findings without an analysis, oldest first, and counts the rest as skipped', () => {
    const findings = [
      mk('fnd_new00001', 'confirmed', null, '2026-11-20T10:00:00Z'),
      mk('fnd_old00001', 'filed', null, '2026-11-01T10:00:00Z'),
      mk('fnd_errored1', 'confirmed', { ...done, status: 'error', layer: null }, '2026-11-10T10:00:00Z'),
      mk('fnd_analysd1', 'filed', done, '2026-11-02T10:00:00Z'),
      mk('fnd_running1', 'confirmed', { ...done, status: 'running', layer: null }, '2026-11-03T10:00:00Z'),
      mk('fnd_suspect1', 'suspect', null, '2026-11-04T10:00:00Z'),
      mk('fnd_rejectd1', 'rejected', null, '2026-11-05T10:00:00Z'),
      mk('fnd_flaky001', 'flaky', null, '2026-11-06T10:00:00Z'),
    ];
    const { start, skipped } = backfillSelection(findings);
    expect(start.map((f) => f.id)).toEqual(['fnd_old00001', 'fnd_errored1', 'fnd_new00001']);
    // Skipped: only the analysable ones that already have an analysis (finished or running).
    expect(skipped).toBe(2);
  });

  it('starts nothing when every finding is analysed', () => {
    expect(backfillSelection([mk('fnd_analysd1', 'confirmed', done, '2026-11-02T10:00:00Z')])).toEqual({ start: [], skipped: 1 });
    expect(backfillSelection([])).toEqual({ start: [], skipped: 0 });
  });
});
