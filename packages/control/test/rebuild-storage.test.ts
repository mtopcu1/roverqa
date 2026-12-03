// Storage for the rebuild (migrations/0045_rebuild_storage.sql, src/store): the classes of behaviour the tables hold.
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssignmentResult, MapSnapshotV2, newRecordId, type Run } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS_DIR, migrate, openDb } from '../src/db/migrate.js';
import { RawStore } from '../src/store/raw.js';
import { rowTables } from '../src/store/row-schema.js';
import { fixtures, mapEnv, seedParents } from './helpers/env.js';
import { APP, assignment, frame, health, inputId, lead, plan, streamOf, target, verdict } from './helpers/records.js';

const run = (over: Partial<Run> = {}): Run => ({
  id: 'run_01JRB0000000000000000000A1',
  project_id: fixtures().project.id,
  status: 'queued',
  fleet: fixtures().runs[0]!.fleet,
  build_id: null,
  changelog: null,
  file_issues: null,
  created_at: '2026-12-01T10:00:00.000Z',
  started_at: null,
  ended_at: null,
  end_reason: null,
  report: null,
  ...over,
});

function env(checkerOfNewRun?: () => 'engine' | 'builtin') {
  const db = openDb(':memory:');
  migrate(db);
  const store = new RawStore(db, { checkerOfNewRun: checkerOfNewRun ?? null });
  store.putProject(fixtures().project);
  return { db, store };
}

describe('the checker of a run', () => {
  it('a run row cannot be created without a checker', () => {
    const { db, store } = env();
    // Through the store: no checker on the run and nobody to choose one.
    expect(() => store.putRun(run())).toThrow(/checker/);
    // Past the store: the table refuses the row itself.
    const insert = (checker: string | null) =>
      db
        .prepare("INSERT INTO runs (id, project_id, status, fleet_json, created_at, checker) VALUES (?, ?, 'queued', '[]', ?, ?)")
        .run('run_01JRB0000000000000000000A2', fixtures().project.id, '2026-12-01T10:00:00.000Z', checker);
    expect(() => insert(null)).toThrow(/a run has a checker/);
    expect(() => insert('somebody')).toThrow(/CHECK/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });
    insert('engine');
    expect(store.run('run_01JRB0000000000000000000A2').checker).toBe('engine');
  });

  it('is the one chosen when the row is created, and is read back', () => {
    const { store } = env(() => 'engine');
    store.putRun(run());
    expect(store.run(run().id).checker).toBe('engine');
    // A run that names its checker keeps it, whatever would be chosen.
    store.putRun(run({ id: 'run_01JRB0000000000000000000A3', checker: 'builtin' }));
    expect(store.run('run_01JRB0000000000000000000A3').checker).toBe('builtin');
  });

  it('never changes once the run exists', () => {
    const { db, store } = env(() => 'engine');
    store.putRun(run());
    expect(() => store.putRun(run({ checker: 'builtin' }))).toThrow(/never changes/);
    expect(() => db.prepare("UPDATE runs SET checker = 'builtin' WHERE id = ?").run(run().id)).toThrow(/never changes/);
    expect(() => db.prepare('UPDATE runs SET checker = NULL WHERE id = ?').run(run().id)).toThrow(/never changes/);
    // A caller that read the run earlier, or built it without the field, updates the row and the checker stays.
    store.putRun(run({ status: 'running' }));
    expect(store.run(run().id)).toMatchObject({ status: 'running', checker: 'engine' });
  });

  it('stays unknown on a run from before the column existed', () => {
    const { db, store } = env(() => 'engine');
    // Such a row can only be made with the trigger away: it stands for a row an older control wrote.
    db.exec('DROP TRIGGER runs_checker_required');
    db.prepare("INSERT INTO runs (id, project_id, status, fleet_json, created_at) VALUES (?, ?, 'running', ?, ?)").run(
      run().id,
      run().project_id,
      JSON.stringify(run().fleet),
      run().created_at,
    );
    expect(store.run(run().id).checker).toBeUndefined();
    store.putRun({ ...store.run(run().id), status: 'completed' });
    expect(store.run(run().id).checker).toBeUndefined();
    expect(() => store.putRun({ ...store.run(run().id), checker: 'builtin' })).toThrow(/never changes/);
  });
});

describe('what a job carries', () => {
  it('keeps its home area and its outcome, and neither is there before it is written', () => {
    const e = mapEnv();
    seedParents(e);
    const job = fixtures().jobs[0]!;
    expect(e.store.job(job.id).outcome).toBeUndefined();
    expect(e.store.jobHomeArea(job.id)).toBeNull();
    e.store.setJobHomeArea(job.id, 'settings');
    e.store.putJob({ ...e.store.job(job.id), outcome: { type: 'blocked', reason: { known: false, reason: 'app_unhealthy' } } });
    expect(e.store.job(job.id).outcome).toEqual({ type: 'blocked', reason: { known: false, reason: 'app_unhealthy' } });
    // Writing the job again does not touch the home area: it is not part of the job as the API shows it.
    expect(e.store.jobHomeArea(job.id)).toBe('settings');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

const AT = '2026-12-01T10:00:05.000Z';

function stores() {
  const e = mapEnv();
  seedParents(e);
  const job = fixtures().jobs[0]!;
  const owner = { project_id: job.project_id, run_id: job.run_id, job_id: job.id, checker: 'engine' as const };
  return { ...e, job, owner };
}

describe('records are kept in the order of their stream', () => {
  it('numbers the records of a stream as they arrive, every type counted, and reads them back as sent', () => {
    const { store, owner } = stores();
    const s = streamOf();
    const sent = [
      s.input(0),
      s.input(1),
      s.act(0, 1),
      s.gap(1),
      s.input(5, { act_id: newRecordId('act'), frames: { before: frame(50), after: frame(51) } }),
    ];
    expect(sent.map((r) => store.records.append(owner, r, AT).record_no)).toEqual([0, 1, 2, 3, 4]);
    const back = store.records.records(s.stream);
    expect(back.map((r) => r.record)).toEqual(sent);
    expect(back.flatMap((r) => r.problems)).toEqual([]);
    expect(store.records.stream(s.stream)).toMatchObject({ ...owner, records: 5, forwarded_no: -1 });
  });

  it('a record with an id that is sent again is stored once and keeps its number', () => {
    const { store, owner } = stores();
    const s = streamOf();
    const first = s.input(0);
    expect(store.records.append(owner, first, AT)).toMatchObject({ stored: true, record_no: 0 });
    expect(store.records.append(owner, s.input(1), AT)).toMatchObject({ stored: true, record_no: 1 });
    expect(store.records.append(owner, first, AT)).toMatchObject({ stored: false, record_no: 0 });
    expect(store.records.records(s.stream)).toHaveLength(2);
  });

  it('a record out of order is stored with what the order check found, never dropped', () => {
    const { store, owner } = stores();
    const s = streamOf();
    store.records.append(owner, s.input(0), AT);
    const hole = store.records.append(owner, s.input(2), AT);
    expect(hole.stored).toBe(true);
    expect(hole.problems.map((p) => p.rule)).toEqual(['seq_hole']);
    // The check goes on from where the stream is, across calls: the next input in order has no problem.
    expect(store.records.append(owner, s.input(3), AT).problems).toEqual([]);
    expect(store.records.records(s.stream).map((r) => r.problems.map((p) => p.rule))).toEqual([[], ['seq_hole'], []]);
  });

  it('a rejected record and a report are stored and can be listed for their job', () => {
    const { store, owner, job } = stores();
    const s = streamOf();
    const input = s.input(0);
    const rejected = s.rejected({ kind: 'press', frames: null });
    for (const r of [input, rejected, s.report(inputId(input)), s.input(1)]) store.records.append(owner, r, AT);
    expect(store.records.recordsOfJob(job.id, ['rejected']).map((r) => r.record)).toEqual([rejected]);
    expect(store.records.recordsOfJob(job.id).map((r) => r.record.type)).toEqual(['input', 'rejected', 'report', 'input']);
    // Neither moves the order check: the input after them is in order.
    expect(store.records.records(s.stream).flatMap((r) => r.problems)).toEqual([]);
    expect(store.records.byId('input', inputId(input))).toMatchObject({ job_id: job.id, record_no: 0, record: input });
    expect(store.records.byId('input', 'inp_0000')).toBeNull();
  });

  it('a stream belongs to one job', () => {
    const { store, owner } = stores();
    const s = streamOf();
    store.records.append(owner, s.input(0), AT);
    expect(() => store.records.append({ ...owner, job_id: fixtures().jobs[1]!.id }, s.input(1), AT)).toThrow(/belongs to job/);
  });

  it('what waits for the engine is read in the order of the streams, and only for engine runs', () => {
    const { store, owner } = stores();
    const late = streamOf(undefined, '2026-12-01T10:00:02.000Z');
    const early = streamOf(undefined, '2026-12-01T10:00:01.000Z');
    const builtin = streamOf(undefined, '2026-12-01T10:00:00.000Z');
    for (const seq of [0, 1, 2]) store.records.append(owner, late.input(seq), AT);
    store.records.append(owner, early.input(0), AT);
    store.records.append({ ...owner, checker: 'builtin' }, builtin.input(0), AT);
    expect(store.records.waitingStreams().map((s) => s.stream)).toEqual([early.stream, late.stream]);
    expect(store.records.waiting()).toBe(4);
    expect(store.records.pending(late.stream, 2).map((r) => r.record_no)).toEqual([0, 1]);

    // A failed try keeps everything; a taken batch moves the stream on and never back.
    store.records.markForwardFailed(late.stream, 'connect ECONNREFUSED', AT);
    expect(store.records.stream(late.stream)?.forward).toEqual({ failures: 1, error: 'connect ECONNREFUSED', tried_at: AT });
    expect(store.records.pending(late.stream, 10).map((r) => r.record_no)).toEqual([0, 1, 2]);
    store.records.markForwarded(late.stream, 1);
    store.records.markForwarded(late.stream, 0);
    expect(store.records.pending(late.stream, 10).map((r) => r.record_no)).toEqual([2]);
    expect(store.records.stream(late.stream)?.forward.failures).toBe(0);
    store.records.markForwarded(late.stream, 2);
    store.records.markForwarded(early.stream, 0);
    expect(store.records.waitingStreams()).toEqual([]);
    expect(store.records.waiting(owner.project_id)).toBe(0);
    // The records stay after the engine took them.
    expect(store.records.records(late.stream)).toHaveLength(3);
  });

  it('keeps what the engine said about the start of a stream, as sent, unknown included', () => {
    const { store, owner } = stores();
    const s = streamOf();
    store.records.append(owner, s.input(0), AT);
    expect(store.records.stream(s.stream)?.start_screen).toBeUndefined();
    store.records.setStartScreen(s.stream, { known: false, reason: 'no_prior' });
    expect(store.records.stream(s.stream)?.start_screen).toEqual({ known: false, reason: 'no_prior' });
  });
});

describe('leads, checks and verdicts are stored as sent', () => {
  const from = (o: { project_id: string }) => ({ project_id: o.project_id, checker: 'engine' as const, run_id: null, job_id: null });

  it('a lead is read back as it was sent, held gate and reason included, and is found by the key it came with', () => {
    const { store, owner } = stores();
    const held = lead({ id: 'lead:2', gate: { type: 'held', reason: 'expectation_unknown' } });
    expect(store.leads.put(lead(), from(owner), AT)).toBe(true);
    expect(store.leads.put(held, from(owner), AT)).toBe(true);
    expect(store.leads.get(owner.project_id, 'lead:2')).toMatchObject({ lead: held, status: 'open', checker: 'engine', finding_id: null });
    expect(store.leads.withKey(owner.project_id, 'k:9f2c').map((l) => l.lead_id)).toEqual(['lead:1', 'lead:2']);
    expect(store.leads.withKey(owner.project_id, 'k:other')).toEqual([]);
  });

  it('a lead that is sent again is replaced as sent and keeps where it is', () => {
    const { store, owner } = stores();
    store.leads.put(lead(), from(owner), AT);
    store.leads.setStatus(owner.project_id, 'lead:1', 'checking', null, AT);
    const again = lead({ sightings: [{ input_id: newRecordId('input'), state_id: 'st:settings' }] });
    expect(store.leads.put(again, from(owner), AT)).toBe(false);
    expect(store.leads.get(owner.project_id, 'lead:1')).toMatchObject({ lead: again, status: 'checking' });
    expect(store.leads.list(owner.project_id, ['open'])).toEqual([]);
    expect(store.leads.list(owner.project_id).map((l) => l.lead_id)).toEqual(['lead:1']);
  });

  it('a check goes from asked to running to judged, and the verdict is read back with every attempt judgement', () => {
    const { store, owner } = stores();
    store.leads.put(lead(), from(owner), AT);
    const check = store.leads.openCheck('chk_1', owner.project_id, 'lead:1', AT);
    expect(check).toMatchObject({ state: 'requested', verdict: null, waiting: null });
    const waiting = { known: false as const, reason: 'infra' as const, infra: { service: 'engine', kind: 'outage' as const } };
    store.leads.setWaiting('chk_1', waiting, AT);
    expect(store.leads.openChecks().map((c) => c.waiting)).toEqual([waiting]);

    store.leads.addPlan('chk_1', plan(), AT);
    store.leads.setPlanJob(owner.project_id, 'plan:1', owner.job_id);
    expect(store.leads.check('chk_1')).toMatchObject({ state: 'running', waiting: null });
    expect(store.leads.planOfJob(owner.job_id)).toMatchObject({ plan: plan(), check_id: 'chk_1', job_end: null });
    store.leads.endPlanJob(owner.job_id, AT);
    expect(store.leads.plansOf('chk_1').map((p) => p.job_end)).toEqual([AT]);

    const sent = verdict('flaky', ['violated', 'unknown', 'clear']);
    expect(store.leads.judge('chk_1', sent, AT)).toMatchObject({ state: 'judged', verdict: sent });
    expect(store.leads.checksOf(owner.project_id, 'lead:1').map((c) => c.verdict)).toEqual([sent]);
    expect(store.leads.openChecks()).toEqual([]);
    // Judged once: another verdict for the same check is refused and the first one stays.
    expect(() => store.leads.judge('chk_1', verdict('reproduced', ['violated', 'violated']), AT)).toThrow(/takes no verdict/);
    expect(store.leads.check('chk_1')?.verdict).toEqual(sent);
  });

  it('a check of a lead control does not hold is refused', () => {
    const { store, owner } = stores();
    expect(() => store.leads.openCheck('chk_1', owner.project_id, 'lead:none', AT)).toThrow(/not found/);
  });

  it('keeps one cursor per project and checker', () => {
    const { store, owner } = stores();
    expect(store.leads.cursor(owner.project_id, 'engine')).toBeNull();
    store.leads.setCursor(owner.project_id, 'engine', 'c:2', AT);
    expect(store.leads.cursor(owner.project_id, 'engine')).toBe('c:2');
    expect(store.leads.cursor(owner.project_id, 'builtin')).toBeNull();
  });
});

describe('assignments and their results', () => {
  it('a job has one open assignment, and its result is stored as sent, once', () => {
    const { store, job } = stores();
    const of = { project_id: job.project_id, run_id: job.run_id };
    const first = assignment(job.id);
    store.assignments.open(first, of, AT);
    expect(() => store.assignments.open(assignment(job.id), of, AT)).toThrow(/open assignment/);
    expect(store.assignments.openOf(job.id)?.assignment).toEqual(first);

    const skipped = AssignmentResult.parse({
      assignment_id: first.id,
      result: { type: 'skipped', reason_code: 'not_visible', said: 'the button is not on this screen' },
    });
    expect(store.assignments.setResult(skipped, AT).stored).toBe(true);
    const again = AssignmentResult.parse({ assignment_id: first.id, result: { type: 'executed', input_ids: [newRecordId('input')] } });
    expect(store.assignments.setResult(again, AT).stored).toBe(false);
    expect(store.assignments.get(first.id)).toMatchObject({ result: skipped.result, result_at: AT });
    expect(store.assignments.openOf(job.id)).toBeNull();
    // A result for an assignment control never opened changes nothing.
    const stray = AssignmentResult.parse({ assignment_id: newRecordId('assignment'), result: { type: 'skipped', reason_code: 'other' } });
    expect(store.assignments.setResult(stray, AT)).toEqual({ stored: false, assignment: null });
  });

  it('counts results, and the follow rate comes from them alone', () => {
    const { store, job } = stores();
    const of = { project_id: job.project_id, run_id: job.run_id };
    expect(store.assignments.counts({ job_id: job.id }).follow_rate).toBeNull();
    const results = [
      { type: 'executed', input_ids: [newRecordId('input')] },
      // The words of a skip say it went well; the result is still a skip.
      { type: 'skipped', reason_code: 'other', said: 'done, I pressed it' },
      { type: 'skipped', reason_code: 'no_route' },
      { type: 'executed', input_ids: [newRecordId('input')] },
    ];
    for (const result of results) {
      const a = assignment(job.id);
      store.assignments.open(a, of, AT);
      store.assignments.setResult(AssignmentResult.parse({ assignment_id: a.id, result }), AT);
    }
    store.assignments.open(assignment(job.id), of, AT);
    expect(store.assignments.counts({ job_id: job.id })).toEqual({
      open: 1,
      executed: 2,
      skipped: 2,
      skipped_by: { other: 1, no_route: 1 },
      follow_rate: 0.5,
    });
    expect(store.assignments.counts({ run_id: job.run_id! }).executed).toBe(2);
    expect(store.assignments.ofJob(job.id)).toHaveLength(5);
  });

  it('keeps apart a checker that cannot say what is left and one that says nothing is left', () => {
    const { store, job } = stores();
    const j = { id: job.id, project_id: job.project_id, run_id: job.run_id };
    expect(store.assignments.targetAnswer(job.id)).toBeNull();
    const cannotSay = { known: false as const, reason: 'infra' as const, infra: { service: 'engine', kind: 'outage' as const } };
    store.assignments.putTargetAnswer(j, cannotSay, AT);
    expect(store.assignments.targetAnswer(job.id)).toEqual({ asked_at: AT, answer: 'unknown', unknown: cannotSay });
    store.assignments.putTargetAnswer(j, { known: true, value: [], confidence: 1, source: 'engine' }, AT);
    expect(store.assignments.targetAnswer(job.id)).toEqual({ asked_at: AT, answer: 'none_left' });
    store.assignments.putTargetAnswer(j, { known: true, value: [target()], confidence: 1, source: 'engine' }, AT);
    expect(store.assignments.targetAnswersOfRun(job.run_id!).get(job.id)).toEqual({ asked_at: AT, answer: 'targets', count: 1 });
  });
});

describe('app health and the map snapshot', () => {
  it('keeps the last check of each kind per app instance, and an unknown result stays unknown', () => {
    const { store } = stores();
    expect(store.appHealth.latest(APP)).toBeNull();
    const reachable = health('healthy');
    const start = health('unknown', { check: 'start_screen', reporter: 'agent', at: '2026-12-01T10:00:03.000Z' });
    expect(store.appHealth.put(reachable, AT)).toBe(true);
    expect(store.appHealth.put(start, AT)).toBe(true);
    expect(store.appHealth.of(APP)).toEqual([start, reachable]);
    expect(store.appHealth.latest(APP)).toEqual(start);
    expect(store.db.prepare('SELECT result FROM app_instance_health WHERE check_kind = ?').get('start_screen')).toEqual({
      result: 'unknown',
    });
    // A check that arrives late does not replace a later one of its kind.
    expect(store.appHealth.put(health('unhealthy', { at: '2026-12-01T09:00:00.000Z' }), AT)).toBe(false);
    expect(store.appHealth.put(health('unhealthy', { at: '2026-12-01T10:00:09.000Z' }), AT)).toBe(true);
    expect(store.appHealth.all().map((h) => [h.check, h.result.known && h.result.value])).toEqual([
      ['reachable', 'unhealthy'],
      ['start_screen', false],
    ]);
  });

  it('keeps the last map a checker sent, as sent', () => {
    const { store, owner } = stores();
    expect(store.mapSnapshots.get(owner.project_id)).toBeNull();
    const snapshot = MapSnapshotV2.parse({
      screens: [{ id: 'scr:settings', name: 'Settings', states: [{ id: 'st:settings' }] }],
      edges: [],
      start: { known: false, reason: 'no_prior' },
    });
    store.mapSnapshots.put(owner.project_id, snapshot, AT);
    expect(store.mapSnapshots.get(owner.project_id)).toEqual({ snapshot, fetched_at: AT });
  });
});

describe('what was there before', () => {
  it('no table or column that existed is changed: only additions', () => {
    const before = openDb(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'roverqa-mig-'));
    for (const f of readdirSync(MIGRATIONS_DIR)) if (f < '0045') copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    migrate(before, dir);
    const after = openDb(':memory:');
    migrate(after);
    const columns = (db: typeof before, table: string) =>
      (db.prepare(`PRAGMA table_info('${table}')`).all() as { name: string; type: string; notnull: number }[]).map(
        (c) => `${c.name} ${c.type} ${c.notnull}`,
      );
    for (const table of rowTables(before)) {
      const now = columns(after, table);
      expect(now.slice(0, columns(before, table).length), table).toEqual(columns(before, table));
      const added = now.slice(columns(before, table).length);
      if (added.length) expect([table, added]).toEqual(expect.arrayContaining([expect.stringMatching(/^(runs|jobs)$/)]));
    }
    expect(columns(after, 'runs').at(-1)).toBe('checker TEXT 0');
    expect(columns(after, 'jobs').slice(-3)).toEqual(['home_area TEXT 0', 'outcome_json TEXT 0', 'note_kind TEXT 0']);
    rmSync(dir, { recursive: true, force: true });
  });
});
