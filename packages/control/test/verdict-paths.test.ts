// Verdict paths the protocol tests don't reach, driven on the seeded fixtures with the manual clock:
// - a finding that reproduces is checked for duplicates once more before it is confirmed (two reports of one bug
//   verified side by side must not both be confirmed and filed);
// - the verdict of a repro job without a layer (queued before the layers were the repro, in flight across an
//   upgrade): reproduced → confirmed, partial → flaky;
// - the retry of an inconclusive finding replays another sighting's recording.
import type { Finding, Job } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedFixtures } from '../src/seed.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const CONFIRMED = 'fnd_tb0006'; // confirmed, Members page, reported on a tap
const OTHER = 'fnd_tb0003'; // another bug on the Members page, reported on a typed input
let t: ReturnType<typeof testControl>;
let clock: ManualClock;

beforeEach(async () => {
  clock = new ManualClock('2026-11-25T10:00:00.000Z');
  t = testControl({ clock });
  await seedFixtures(t.ctl, fixtures());
  const p = t.ctl.store.project(fixtures().project.id);
  t.ctl.store.putProject({ ...p, github: p.github ? { ...p.github, auto_file: false } : p.github });
});
afterEach(() => t.close());

const get = (id: string) => t.ctl.findings.get(id);
const sessionOf = (id: string) =>
  t.ctl.db.prepare('SELECT reported_session_id AS s, reported_step_id AS st FROM findings WHERE id = ?').get(id) as {
    s: string;
    st: string;
  };

/** A new report of the bug `from` describes: a copy of its row with another id, a later report time and `set`. */
function copyFinding(from: string, id: string, set: Record<string, string | number | null>): string {
  const db = t.ctl.db;
  db.exec('DROP TABLE IF EXISTS temp.f');
  db.prepare('CREATE TEMP TABLE f AS SELECT * FROM findings WHERE id = ?').run(from);
  const cols = { id, reported_at: '2026-11-25T09:00:00.000Z', duplicate_of: null, occurrences: 1, sightings_json: null, ...set };
  db.prepare(
    `UPDATE temp.f SET ${Object.keys(cols)
      .map((k) => `${k} = ?`)
      .join(', ')}`,
  ).run(...Object.values(cols));
  // findings.rowid is a column of its own (vec_findings keys on it): a new row needs a new one.
  db.exec('UPDATE temp.f SET rowid = (SELECT MAX(rowid) + 1 FROM main.findings)');
  db.exec('INSERT INTO findings SELECT * FROM temp.f; DROP TABLE temp.f');
  return id;
}

/** Finished attempts of one repro job, stored as the agent would. */
function attempts(findingId: string, jobId: string, outcomes: string[]): Job {
  const job: Job = {
    id: jobId,
    project_id: fixtures().project.id,
    run_id: null,
    kind: 'repro',
    persona_id: t.ctl.store.project(fixtures().project.id).personas[0]!.id,
    mode: null,
    finding_id: findingId,
    agent_id: null,
    status: 'completed',
    created_at: clock.now().toISOString(),
    started_at: clock.now().toISOString(),
    ended_at: clock.now().toISOString(),
    outcome_summary: null,
    app_instance: null,
  };
  t.ctl.store.putJob(job);
  const insert = t.ctl.db.prepare(
    `INSERT INTO repro_attempts (id, finding_id, job_id, started_at, ended_at, outcome, failed_at_step, attempt_index, mode, purpose)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'replay', 'confirm')`,
  );
  const now = clock.now().toISOString();
  for (const [i, outcome] of outcomes.entries()) insert.run(`rep_${jobId.slice(4)}${i}`, findingId, jobId, now, now, outcome, i);
  return job;
}

describe('dedupe once more after a repro', () => {
  it('a second report of a confirmed bug that reproduces becomes its duplicate, not a second confirmed finding', async () => {
    const id = copyFinding(CONFIRMED, 'fnd_again00001', { status: 'repro_running' });
    await t.ctl.findingsFlow.conclude(id, attempts(id, 'job_again00001', ['reproduced', 'reproduced', 'reproduced']));
    expect(get(id)).toMatchObject({ status: 'duplicate', duplicate_of: CONFIRMED });
    expect(get(CONFIRMED).occurrences).toBe(2);
  });
});

describe('verdict of a repro job without a layer', () => {
  it('reproduced (3/3) on a bug seen once → confirmed', async () => {
    const id = copyFinding(OTHER, 'fnd_legacy0001', { status: 'repro_running' });
    await t.ctl.findingsFlow.conclude(id, attempts(id, 'job_legacy0001', ['reproduced', 'reproduced', 'reproduced']));
    expect(get(id).status).toBe('confirmed');
  });

  it('partial (1/3) → flaky; none of 3 → not reproduced', async () => {
    const a = copyFinding(OTHER, 'fnd_legacy0002', { status: 'repro_running' });
    await t.ctl.findingsFlow.conclude(a, attempts(a, 'job_legacy0002', ['reproduced', 'not_reproduced', 'not_reproduced']));
    expect(get(a).status).toBe('flaky');
    const b = copyFinding(OTHER, 'fnd_legacy0003', { status: 'repro_queued' });
    await t.ctl.findingsFlow.conclude(b, attempts(b, 'job_legacy0003', ['not_reproduced', 'not_reproduced', 'not_reproduced']));
    expect(get(b).status).toBe('not_reproduced');
  });
});

describe('retry after an inconclusive round', () => {
  it("replays another sighting's recording", async () => {
    const own = sessionOf(CONFIRMED);
    const other = sessionOf(OTHER);
    const sighting = (finding_id: string, s: { s: string; st: string }, rule: 'first' | 'same_screen_symptom') => ({
      finding_id,
      session_id: s.s,
      step_id: s.st,
      reported_at: '2026-11-20T09:00:00.000Z',
      symptom_check: 'x',
      rule,
      score: rule === 'first' ? null : 0.95,
    });
    const id = copyFinding(CONFIRMED, 'fnd_retry00001', {
      status: 'inconclusive',
      repro_rounds: 1,
      updated_at: '2026-11-23T10:00:00.000Z',
      sightings_json: JSON.stringify([sighting('fnd_retry00001', own, 'first'), sighting(OTHER, other, 'same_screen_symptom')]),
    });
    expect(t.ctl.findingsFlow.layers.sourceSteps(get(id)).at(-1)!.id).toBe(own.st);

    await t.ctl.findingsFlow.sweep();
    const f: Finding = get(id);
    expect(f.status).toBe('repro_queued');
    expect(f.path_source).toBe(OTHER);
    // The new round's paths come from the other sighting's session, up to its reported step.
    const steps = t.ctl.findingsFlow.layers.sourceSteps(f);
    expect(steps.at(-1)!.id).toBe(other.st);
    expect(new Set(steps.map((s) => s.session_id))).toEqual(new Set([other.s]));
  });
});
