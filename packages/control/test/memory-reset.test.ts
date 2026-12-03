// Memory starts from zero (memory/reset.ts, migration 0047): at the switch to records, per project, control's mirrors
// of what the engine holds are emptied, the open leads are closed as "rebuilt", control's own map and steering picks
// stay as the archive of runs with the built-in checker, and the findings with their history are not touched.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Db, MIGRATIONS_DIR, migrate, openDb } from '../src/db/migrate.js';
import { memoryReset, REBUILT, resetProject, startFromZero } from '../src/memory/reset.js';
import { seedFixtures } from '../src/seed.js';
import { all, one } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { lead } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const OTHER = 'prj_other';
const BEFORE = '2026-11-01T10:00:00.000Z';
const AT = '2026-12-01T10:00:00.000Z';

let t: ReturnType<typeof testControl> | null = null;
afterEach(() => {
  t?.close();
  t = null;
});

/** For a database without a control over it: no job is waiting there. */
const NO_JOBS = { cancel: () => null };

const count = (db: Db, table: string, projectId = PROJECT): number =>
  one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`, projectId)?.n ?? 0;
const rows = (db: Db, table: string, order: string): unknown[] => all(db, `SELECT * FROM ${table} ORDER BY ${order}`);

/** The fixture project with findings, a map and picks, as a project that ran before the switch. */
async function seeded() {
  t = testControl({ clock: new ManualClock(AT) });
  await seedFixtures(t.ctl, fixtures());
  return t.ctl;
}

/** Rows in every mirror of engine truth, and leads in every state, for one project. */
function fillMirrors(ctl: Awaited<ReturnType<typeof seeded>>, projectId = PROJECT): { findingId: string } {
  const db = ctl.db;
  const findingId = one<{ id: string }>(db, 'SELECT id FROM findings WHERE project_id = ? ORDER BY id', PROJECT)?.id ?? '';
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  const p = projectId;
  run("INSERT INTO engine_screens (id, project_id, name, key_area, key_kind) VALUES (?, ?, 'Board', 'board', 'page')", `es_${p}`, p);
  run(
    'INSERT INTO engine_screen_ids (observation_id, project_id, screen_id, recorded_at) VALUES (?, ?, ?, ?)',
    `obs_${p}`,
    p,
    `es_${p}`,
    BEFORE,
  );
  run("INSERT INTO engine_map_state (project_id, map_version, state_json, fetched_at) VALUES (?, 3, '{}', ?)", p, BEFORE);
  run("INSERT INTO map_snapshots (project_id, snapshot_json, fetched_at) VALUES (?, '{}', ?)", p, BEFORE);
  run("INSERT INTO engine_lead_cursors (project_id, cursor, polled_at) VALUES (?, 'c9', ?)", p, BEFORE);
  run("INSERT INTO lead_cursors (project_id, checker, cursor, polled_at) VALUES (?, 'engine', 'c9', ?)", p, BEFORE);
  run(
    "INSERT INTO engine_fact_outbox (fact_id, project_id, stream, seq, fact_json, received_at) VALUES (?, ?, 's1', 0, '{}', ?)",
    `f_${p}`,
    p,
    BEFORE,
  );
  run("INSERT INTO engine_fact_refs (fact_id, project_id, job_id, received_at) VALUES (?, ?, 'job_1', ?)", `f_${p}`, p, BEFORE);
  if (p === PROJECT) {
    run(
      "INSERT INTO engine_verify_jobs (job_id, finding_id, plan_id, strategy, created_at) VALUES ('job_v1', ?, 'plan-1', 0, ?)",
      findingId,
      BEFORE,
    );
    run(
      "INSERT INTO engine_verify_attempts (job_id, attempt_index, plan_id, attempt_json, received_at) VALUES ('job_v1', 0, 'plan-1', '{}', ?)",
      BEFORE,
    );
    run(
      `INSERT INTO engine_verifications (finding_id, project_id, state, plan_id, plan_json, report_json, created_at, updated_at)
       VALUES (?, ?, 'done', 'plan-1', '{"id":"plan-1"}', '{"outcome":"reproduced"}', ?, ?)`,
      findingId,
      p,
      BEFORE,
      BEFORE,
    );
  }
  for (const status of ['suspect', 'warning', 'dismissed']) {
    run(
      `INSERT INTO engine_leads (lead_id, project_id, status, lead_json, raised_at, pulled_at, updated_at, note, dismiss_state, dismiss_attempts)
       VALUES (?, ?, ?, '{}', ?, ?, ?, ?, ?, ?)`,
      `old_${status}_${p}`,
      p,
      status,
      BEFORE,
      BEFORE,
      BEFORE,
      status === 'dismissed' ? 'not a bug' : null,
      null,
      0,
    );
  }
  const from = { project_id: p, checker: 'engine' as const, run_id: null, job_id: null };
  for (const status of ['open', 'checking', 'reproduced', 'not_reproduced', 'flaky', 'dismissed']) {
    const l = lead({ id: `lead-${status}-${p}`, key: `key-${status}` });
    ctl.store.leads.put(l, from, BEFORE);
    if (status !== 'open') ctl.store.leads.setStatus(p, l.id, status as 'checking', status === 'dismissed' ? 'not a bug' : null, BEFORE);
  }
  ctl.store.leads.openCheck(`chk_run_${p}`, p, `lead-checking-${p}`, BEFORE);
  ctl.store.leads.openCheck(`chk_old_${p}`, p, `lead-flaky-${p}`, BEFORE);
  run("UPDATE lead_checks SET state = 'stopped' WHERE id = ?", `chk_old_${p}`);
  return { findingId };
}

describe('memory starts from zero', () => {
  it('after the reset every finding and its verification history is still readable', async () => {
    const ctl = await seeded();
    const { findingId } = fillMirrors(ctl);
    const ids = all<{ id: string }>(ctl.db, 'SELECT id FROM findings WHERE project_id = ? ORDER BY id', PROJECT).map((r) => r.id);
    expect(ids.length).toBeGreaterThan(0);
    const read = () => ({
      findings: ids.map((id) => ctl.findings.get(id)),
      events: rows(ctl.db, 'finding_events', 'finding_id, id'),
      attempts: rows(ctl.db, 'repro_attempts', 'finding_id, id'),
      reports: rows(ctl.db, 'engine_verifications', 'finding_id'),
      evidence: rows(ctl.db, 'blobs', 'sha256'),
    });
    const before = read();
    expect(before.findings.some((f) => f.history.length > 0)).toBe(true);
    expect(before.reports).toHaveLength(1);

    ctl.db.prepare("INSERT INTO memory_resets (project_id, state) VALUES (?, 'pending')").run(PROJECT);
    const done = startFromZero(ctl.db, new ManualClock(AT), ctl.jobs);

    expect(done.map((d) => d.project_id)).toEqual([PROJECT]);
    expect(read()).toEqual(before);
    expect(ctl.findings.get(findingId).history).toEqual(before.findings.find((f) => f.id === findingId)?.history);
    expect(done[0]?.counts?.kept.findings).toBe(ids.length);
    expect(done[0]?.counts?.kept.finding_events).toBe(before.events.length);
  });

  it("empties control's mirrors of engine truth for the project", async () => {
    const ctl = await seeded();
    fillMirrors(ctl);
    const counts = resetProject(ctl.db, PROJECT, AT, ctl.jobs);
    for (const table of [
      'engine_screens',
      'engine_screen_ids',
      'engine_map_state',
      'map_snapshots',
      'engine_lead_cursors',
      'lead_cursors',
    ]) {
      expect(count(ctl.db, table), table).toBe(0);
      expect(counts.emptied[table], table).toBe(1);
    }
    for (const table of ['engine_fact_outbox', 'engine_fact_refs']) expect(count(ctl.db, table), table).toBe(0);
    expect(rows(ctl.db, 'engine_verify_jobs', 'job_id')).toEqual([]);
    expect(rows(ctl.db, 'engine_verify_attempts', 'job_id')).toEqual([]);
    expect(counts.emptied).toMatchObject({ engine_fact_outbox: 1, engine_fact_refs: 1, engine_verify_jobs: 1, engine_verify_attempts: 1 });
  });

  it('closes the open leads as "rebuilt" and leaves a lead with a verdict or a dismissal as it is', async () => {
    const ctl = await seeded();
    fillMirrors(ctl);
    const counts = resetProject(ctl.db, PROJECT, AT, ctl.jobs);
    const status = (s: string) => {
      const l = ctl.store.leads.get(PROJECT, `lead-${s}-${PROJECT}`);
      return [l?.status, l?.status_reason];
    };
    expect(status('open')).toEqual(['closed', REBUILT]);
    expect(status('checking')).toEqual(['closed', REBUILT]);
    expect(status('reproduced')).toEqual(['reproduced', null]);
    expect(status('not_reproduced')).toEqual(['not_reproduced', null]);
    expect(status('flaky')).toEqual(['flaky', null]);
    expect(status('dismissed')).toEqual(['dismissed', 'not a bug']);
    expect(ctl.store.leads.openChecks()).toEqual([]);
    expect(counts.closed).toMatchObject({ leads: 2, lead_checks: 1 });
    expect(REBUILT).toBe('rebuilt');
  });

  it('writes nothing to the leads and verifications stored before: their reader shows them closed', async () => {
    const ctl = await seeded();
    const { findingId } = fillMirrors(ctl);
    const second = one<{ id: string }>(
      ctl.db,
      'SELECT id FROM findings WHERE project_id = ? AND id <> ? ORDER BY id',
      PROJECT,
      findingId,
    )?.id;
    ctl.db
      .prepare("INSERT INTO engine_verifications (finding_id, project_id, state, created_at, updated_at) VALUES (?, ?, 'running', ?, ?)")
      .run(second, PROJECT, BEFORE, BEFORE);
    const stored = () => ({
      leads: all(ctl.db, 'SELECT * FROM engine_leads WHERE project_id = ? ORDER BY lead_id', PROJECT),
      verifications: all(ctl.db, 'SELECT * FROM engine_verifications WHERE project_id = ? ORDER BY finding_id', PROJECT),
    });
    const before = stored();
    const counts = resetProject(ctl.db, PROJECT, AT, ctl.jobs);
    expect(stored()).toEqual(before);
    expect(counts.closed).toEqual({ lead_checks: expect.any(Number), leads: expect.any(Number) });
    expect(counts.kept).toMatchObject({ engine_leads: before.leads.length, engine_verifications: before.verifications.length });
  });

  it("keeps control's own map and steering picks, for runs with the built-in checker", async () => {
    const ctl = await seeded();
    fillMirrors(ctl);
    ctl.db
      .prepare(
        `INSERT INTO picks (id, project_id, job_id, kind, why, created_at) SELECT 'pick_archived', ?, id, 'free', 'nothing left', ? FROM jobs WHERE project_id = ? LIMIT 1`,
      )
      .run(PROJECT, BEFORE, PROJECT);
    const own = ['screens', 'transitions', 'picks', 'observations'];
    const before = Object.fromEntries(own.map((table) => [table, count(ctl.db, table)]));
    expect(before.screens).toBeGreaterThan(0);
    expect(before.picks).toBeGreaterThan(0);
    const screens = rows(ctl.db, 'screens', 'id');
    const counts = resetProject(ctl.db, PROJECT, AT, ctl.jobs);
    expect(Object.fromEntries(own.map((table) => [table, count(ctl.db, table)]))).toEqual(before);
    expect(rows(ctl.db, 'screens', 'id')).toEqual(screens);
    expect(counts.kept).toMatchObject({ screens: before.screens, transitions: before.transitions, picks: before.picks });
  });

  it('resets one project and leaves the others alone', async () => {
    const ctl = await seeded();
    ctl.store.putProject({ ...fixtures().project, id: OTHER, name: 'Other' });
    fillMirrors(ctl);
    fillMirrors(ctl, OTHER);
    resetProject(ctl.db, PROJECT, AT, ctl.jobs);
    for (const table of ['engine_screens', 'engine_map_state', 'map_snapshots', 'lead_cursors', 'engine_fact_outbox'])
      expect(count(ctl.db, table, OTHER), table).toBe(1);
    expect(ctl.store.leads.get(OTHER, `lead-open-${OTHER}`)?.status).toBe('open');
    expect(one(ctl.db, 'SELECT status FROM engine_leads WHERE lead_id = ?', `old_warning_${OTHER}`)).toEqual({ status: 'warning' });
    expect(memoryReset(ctl.db, OTHER)).toBeNull();
  });

  it('runs once: a lead that comes after the reset stays open at the next start', async () => {
    const ctl = await seeded();
    fillMirrors(ctl);
    ctl.db.prepare("INSERT INTO memory_resets (project_id, state) VALUES (?, 'pending')").run(PROJECT);
    expect(memoryReset(ctl.db, PROJECT)).toEqual({ project_id: PROJECT, state: 'pending', at: null, counts: null });

    // What control does at every start (the next test builds one over a marked project).
    startFromZero(ctl.db, new ManualClock(AT), ctl.jobs);
    const done = memoryReset(ctl.db, PROJECT);
    expect(done).toMatchObject({ state: 'done', at: AT });
    expect(done?.counts?.closed.leads).toBe(2);

    const from = { project_id: PROJECT, checker: 'engine' as const, run_id: null, job_id: null };
    ctl.store.leads.put(lead({ id: 'lead-after', key: 'key-after' }), from, AT);
    ctl.store.leads.setCursor(PROJECT, 'engine', 'c1', AT);
    expect(startFromZero(ctl.db, new ManualClock('2026-12-02T10:00:00.000Z'), ctl.jobs)).toEqual([]);
    expect(ctl.store.leads.get(PROJECT, 'lead-after')?.status).toBe('open');
    expect(count(ctl.db, 'lead_cursors')).toBe(1);
    expect(memoryReset(ctl.db, PROJECT)).toEqual(done);
  });

  it('control does the reset of a marked project when it is built, before it serves anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rq-memory-reset-'));
    try {
      const opts = { dbPath: join(dir, 'control.db'), encryptionKey: 'a'.repeat(64) };
      const first = testControl({ clock: new ManualClock(BEFORE), ...opts });
      await seedFixtures(first.ctl, fixtures());
      fillMirrors(first.ctl);
      first.ctl.db.prepare("INSERT INTO memory_resets (project_id, state) VALUES (?, 'pending')").run(PROJECT);
      first.ctl.db.close();

      t = testControl({ clock: new ManualClock(AT), ...opts });
      expect(memoryReset(t.ctl.db, PROJECT)).toMatchObject({ state: 'done', at: AT });
      expect(count(t.ctl.db, 'engine_screens')).toBe(0);
      expect(t.ctl.store.leads.get(PROJECT, `lead-open-${PROJECT}`)?.status).toBe('closed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failure half way changes nothing', async () => {
    const ctl = await seeded();
    fillMirrors(ctl);
    ctl.db.exec("CREATE TRIGGER fail_reset BEFORE INSERT ON memory_resets BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect(() => resetProject(ctl.db, PROJECT, AT, ctl.jobs)).toThrow('no');
    expect(count(ctl.db, 'engine_screens')).toBe(1);
    expect(ctl.store.leads.get(PROJECT, `lead-open-${PROJECT}`)?.status).toBe('open');
  });
});

describe('the migration marks the projects of before the switch', () => {
  /** Runs the migrations whose number is in (after, last]. */
  const run = (db: Db, after: string, last: string) => {
    for (const f of readdirSync(MIGRATIONS_DIR).sort()) {
      const no = f.slice(0, 4);
      if (f.endsWith('.sql') && no > after && no <= last) db.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    }
  };

  it('marks every project that exists, and none made later', () => {
    const db = openDb(':memory:');
    run(db, '0000', '0046');
    db.prepare("INSERT INTO projects (id, name, config_json, created_at) VALUES ('prj_old', 'Old', '{}', ?)").run(BEFORE);
    run(db, '0046', '0047');
    db.prepare("INSERT INTO projects (id, name, config_json, created_at) VALUES ('prj_new', 'New', '{}', ?)").run(AT);
    expect(memoryReset(db, 'prj_old')).toEqual({ project_id: 'prj_old', state: 'pending', at: null, counts: null });
    expect(memoryReset(db, 'prj_new')).toBeNull();
    expect(startFromZero(db, new ManualClock(AT), NO_JOBS).map((d) => d.project_id)).toEqual(['prj_old']);
    expect(memoryReset(db, 'prj_old')?.state).toBe('done');
  });

  it('a fresh install has nothing to reset', () => {
    const db = openDb(':memory:');
    migrate(db);
    expect(startFromZero(db, new ManualClock(AT), NO_JOBS)).toEqual([]);
  });
});
