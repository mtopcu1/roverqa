// A memory reset leaves no job from before it that can change a stored finding (memory/reset.ts): the repro jobs of
// the project that have not started are cancelled with the reset, a job that was running can no longer move a finding,
// and no repro job is made again for a finding that was stored before the reset. Such a finding is kept read only.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Finding, Job, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { noopFindingsFlow } from '../src/findings/findings.js';
import { setPendingVerdict } from '../src/findings/pending-verdict.js';
import { JOBS_OF_BEFORE, keptFromBefore, memoryReset, resetProject, startFromZero } from '../src/memory/reset.js';
import { all, one } from '../src/store/rows.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';

const PROJECT = 'prj_taskboard';
const BEFORE = '2026-12-03T22:00:00.000Z';
const AT = '2026-12-03T22:43:00.000Z';
const AFTER = '2026-12-03T22:54:00.000Z';
const DAY_MS = 24 * 3_600_000;
const KEY = 'a'.repeat(64);

const b = fixtures();
const steps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);

type T = ReturnType<typeof testControl>;
const open: T[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function control(clock: ManualClock, dbPath?: string): T {
  const t = testControl({ clock, ...(dbPath ? { dbPath, encryptionKey: KEY } : {}) });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  open.push(t);
  return t;
}

let n = 0;
function report(clock: ManualClock): SuspectReport {
  const step = steps[5]!;
  return {
    finding_id: `fnd_mr${String(++n).padStart(6, '0')}`,
    project_id: PROJECT,
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Memory reset ${n}`,
    severity: 'S4',
    expected: 'e',
    actual: `actual ${n}`,
    reported_steps: 's',
    symptom_check: 'q?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: { act: null, symptom: { question: 'Is X shown?', answer: 'yes', explanation: 'y', image: steps[3]!.screenshot_after } },
  } as unknown as SuspectReport;
}

const reproJobs = (t: T, findingId: string): Job[] =>
  all<{ id: string }>(t.ctl.db, "SELECT id FROM jobs WHERE finding_id = ? AND kind = 'repro' ORDER BY created_at, id", findingId).map((r) =>
    t.ctl.store.job(r.id),
  );

/** A stored finding in `status`, untouched by the flow. */
async function stored(t: T, clock: ManualClock, status: 'suspect' | 'repro_queued' | 'not_reproduced' = 'suspect'): Promise<Finding> {
  t.ctl.findings.flow = noopFindingsFlow;
  const f = await t.ctl.findings.storeSuspect(report(clock));
  t.ctl.findings.flow = t.ctl.findingsFlow;
  if (status === 'suspect') return f;
  t.ctl.findings.transition(f.id, 'repro_queued', 'control', null);
  if (status === 'repro_queued') return t.ctl.findings.get(f.id);
  t.ctl.findings.transition(f.id, 'repro_running', 'control', null);
  return t.ctl.findings.transition(f.id, 'not_reproduced', 'control', '0/3 attempts reproduced');
}

/** A finding whose verification is under way: `repro_queued`, with the first repro job of its verification queued. */
async function verifying(t: T, clock: ManualClock): Promise<{ finding: Finding; job: Job }> {
  const f = await stored(t, clock, 'repro_queued');
  t.ctl.findingsFlow.engine.verify(f.id);
  const [job] = reproJobs(t, f.id);
  expect(job).toMatchObject({ status: 'queued', finding_id: f.id });
  return { finding: t.ctl.findings.get(f.id), job: job! };
}

/** The job is handed to an agent: `assigned` (placed, not started) or `running`. */
function handOut(t: T, clock: ManualClock, job: Job, status: 'assigned' | 'running', agentId = 'agt_reset00001'): void {
  t.ctl.db
    .prepare(
      "INSERT INTO agents (id, name, platform, version, status, current_job_id, last_heartbeat_at, created_at) VALUES (?, 'a', 'linux-container', '0', 'busy', ?, ?, ?)",
    )
    .run(agentId, job.id, clock.now().toISOString(), clock.now().toISOString());
  t.ctl.store.putJob({ ...job, agent_id: agentId, status, started_at: status === 'running' ? clock.now().toISOString() : null });
}

/** Everything the flow does by itself, long after: what a throw or a restart left half-way, and the retry policy. */
async function flowRuns(t: T, clock: ManualClock): Promise<void> {
  await t.ctl.findingsFlow.reconcile();
  clock.advance(3 * DAY_MS);
  await t.ctl.findingsFlow.sweep();
}

describe('a memory reset leaves no job from before it that can change a stored finding', () => {
  it('cancels a queued repro job of the project with the reset, and says why', async () => {
    const clock = new ManualClock(BEFORE);
    const t = control(clock);
    const { finding, job } = await verifying(t, clock);
    clock.set(AT);

    resetProject(t.ctl.db, PROJECT, AT, t.ctl.jobs);

    expect(t.ctl.store.job(job.id)).toMatchObject({ status: 'cancelled', ended_at: AT, outcome_summary: JOBS_OF_BEFORE });
    expect(JOBS_OF_BEFORE).toContain('memory of its project was reset');
    expect(keptFromBefore(t.ctl.db, finding.id)).toBe(true);
    expect(t.ctl.findings.get(finding.id)).toEqual(finding);
    // Nothing takes the verification up again, and the retry policy leaves the finding alone.
    await flowRuns(t, clock);
    expect(t.ctl.findings.get(finding.id)).toEqual(finding);
    expect(reproJobs(t, finding.id).map((j) => j.status)).toEqual(['cancelled']);
  });

  it('cancels a job that was placed and not started: its agent is told to stop it and is free again', async () => {
    const clock = new ManualClock(BEFORE);
    const t = control(clock);
    const { finding, job } = await verifying(t, clock);
    handOut(t, clock, job, 'assigned');
    clock.set(AT);

    resetProject(t.ctl.db, PROJECT, AT, t.ctl.jobs);

    expect(t.ctl.store.job(job.id)).toMatchObject({ status: 'cancelled', outcome_summary: JOBS_OF_BEFORE });
    expect(one(t.ctl.db, "SELECT current_job_id, status FROM agents WHERE id = 'agt_reset00001'")).toEqual({
      current_job_id: null,
      status: 'online',
    });
    const stops = all<{ message_json: string }>(
      t.ctl.db,
      "SELECT message_json FROM agent_outbox WHERE agent_id = 'agt_reset00001' AND type = 'job.stop'",
    );
    expect(stops).toHaveLength(1);
    expect(JSON.parse(stops[0]!.message_json).payload).toMatchObject({ job_id: job.id, reason: JOBS_OF_BEFORE });
    expect(t.ctl.findings.get(finding.id)).toEqual(finding);
  });

  it('is one transaction with the reset: a failure half way leaves the job queued', async () => {
    const clock = new ManualClock(BEFORE);
    const t = control(clock);
    const { job } = await verifying(t, clock);
    t.ctl.db.exec("CREATE TRIGGER fail_reset BEFORE INSERT ON memory_resets BEGIN SELECT RAISE(ABORT, 'no'); END");
    const seen: string[] = [];
    t.ctl.bus.subscribe(PROJECT, (e) => e.type === 'job.updated' && seen.push(e.job.status));

    expect(() => resetProject(t.ctl.db, PROJECT, AT, t.ctl.jobs)).toThrow('no');

    expect(t.ctl.store.job(job.id).status).toBe('queued');
    expect(seen).toEqual([]);
  });

  it('a reset that was done before is cleaned at the next start of control, once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rq-reset-jobs-'));
    dirs.push(dir);
    const dbPath = join(dir, 'control.db');
    const clock = new ManualClock(BEFORE);
    const first = control(clock, dbPath);
    const old = await verifying(first, clock);
    const placed = await verifying(first, clock);
    handOut(first, clock, placed.job, 'assigned');
    // The reset as a control from before this fix did it: recorded as done, the jobs left as they were.
    first.ctl.db.prepare("INSERT INTO memory_resets (project_id, state, at, counts_json) VALUES (?, 'done', ?, '{}')").run(PROJECT, AT);
    // And a finding found after the reset, with its verification queued: that one is not from before.
    clock.set(AFTER);
    const fresh = await verifying(first, clock);
    // A job made after the reset for a finding of before it (the verification of before went on): from before too.
    first.ctl.db.prepare('UPDATE jobs SET created_at = ? WHERE id = ?').run(AFTER, placed.job.id);
    const done = memoryReset(first.ctl.db, PROJECT);
    first.ctl.db.close();

    clock.advance(60_000);
    const startedAt = clock.now().toISOString();
    const second = control(clock, dbPath);
    for (const { job } of [old, placed])
      expect(second.ctl.store.job(job.id)).toMatchObject({ status: 'cancelled', ended_at: startedAt, outcome_summary: JOBS_OF_BEFORE });
    expect(second.ctl.store.job(fresh.job.id).status).toBe('queued');
    expect(second.ctl.findings.get(old.finding.id)).toEqual(old.finding);
    expect(second.ctl.findings.get(fresh.finding.id)).toEqual(fresh.finding);
    expect(memoryReset(second.ctl.db, PROJECT)).toEqual(done);
    second.ctl.db.close();

    // Idempotent: the next start finds nothing to do.
    clock.advance(60_000);
    const third = control(clock, dbPath);
    expect(third.ctl.store.job(old.job.id).ended_at).toBe(startedAt);
    expect(third.ctl.store.job(fresh.job.id).status).toBe('queued');
    expect(startFromZero(third.ctl.db, clock, third.ctl.jobs)).toEqual([]);
    expect(third.ctl.store.job(fresh.job.id).status).toBe('queued');
  });

  it('the verdict of a job that was running at the reset does not change the stored finding', async () => {
    const clock = new ManualClock(BEFORE);
    const t = control(clock);
    const { finding, job } = await verifying(t, clock);
    handOut(t, clock, job, 'running');
    clock.set(AT);
    resetProject(t.ctl.db, PROJECT, AT, t.ctl.jobs);
    // A job that started is left to end by itself.
    expect(t.ctl.store.job(job.id).status).toBe('running');
    const history = t.ctl.findings.get(finding.id).history;

    // It ends: its end is handled, and a verdict reached from it is stored for the flow to apply.
    clock.set(AFTER);
    t.ctl.runs.onJobStatus('agt_reset00001', job.id, 'completed', null);
    await t.ctl.findingsFlow.reconcile();
    setPendingVerdict(t.ctl.db, finding.id, { status: 'not_reproduced', summary: '0/3 attempts reproduced', reason: null });
    await t.ctl.findingsFlow.reconcile();
    await flowRuns(t, clock);

    const after = t.ctl.findings.get(finding.id);
    expect(after.status).toBe('repro_queued');
    expect(after.history).toEqual(history);
    // And the verification does not go on with another job.
    expect(reproJobs(t, finding.id).map((j) => j.status)).toEqual(['completed']);
  });

  it('no repro job is made for a finding stored before the reset: not by the retry policy, not by a person, not at all', async () => {
    const clock = new ManualClock(BEFORE);
    const t = control(clock);
    const waiting = await stored(t, clock, 'not_reproduced');
    clock.set(AT);
    resetProject(t.ctl.db, PROJECT, AT, t.ctl.jobs);
    clock.set(AFTER);

    // The retry policy would queue it again after a day.
    await flowRuns(t, clock);
    expect(t.ctl.findings.get(waiting.id)).toEqual(waiting);
    // A person asking for a retry is told why not, and nothing changes.
    await expect(t.ctl.findings.action(waiting.id, 'retry_repro', null)).rejects.toThrow(/stored before the memory of its project was reset/);
    await expect(t.ctl.findings.action(waiting.id, 'analyze_repro', null)).rejects.toThrow(/read only/);
    expect(t.ctl.findings.get(waiting.id)).toEqual(waiting);
    // And the queue itself refuses a repro job for it, whoever asks.
    const spec = { projectId: PROJECT, findingId: waiting.id, personaFromSessionId: waiting.reported_session_id };
    expect(() => t.ctl.jobs.enqueue(spec)).toThrow(/read only/);
    expect(reproJobs(t, waiting.id)).toEqual([]);
  });

  it('a finding found after the reset is verified as before', async () => {
    const clock = new ManualClock(BEFORE);
    const t = control(clock);
    await stored(t, clock);
    clock.set(AT);
    resetProject(t.ctl.db, PROJECT, AT, t.ctl.jobs);
    clock.set(AFTER);

    const { finding, job } = await verifying(t, clock);
    expect(keptFromBefore(t.ctl.db, finding.id)).toBe(false);
    expect(startFromZero(t.ctl.db, clock, t.ctl.jobs)).toEqual([]);
    expect(t.ctl.store.job(job.id).status).toBe('queued');
    setPendingVerdict(t.ctl.db, finding.id, { status: 'not_reproduced', summary: '0/3 attempts reproduced', reason: null });
    await t.ctl.findingsFlow.reconcile();
    expect(t.ctl.findings.get(finding.id).status).toBe('not_reproduced');
  });
});
