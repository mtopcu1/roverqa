// A verification verdict is never lost: a throw after the verdict, a crash before it was applied, or a finished job
// whose end was never handled. The sweep (and startup) finish what was left, or end the verification inconclusive.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Finding, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';

const KEY = 'c'.repeat(64);
const b = fixtures();
const fixtureSteps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);
const image = fixtureSteps[3]!.screenshot_after;

let dir: string | null = null;
const open: ReturnType<typeof testControl>[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

function control(clock: ManualClock, dbPath?: string, seed = true) {
  const t = testControl({ clock, ...(dbPath ? { dbPath, encryptionKey: KEY } : {}) });
  if (seed) seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  open.push(t);
  return t;
}

const settle = () => new Promise((r) => setTimeout(r, 30));

let n = 0;
async function suspect(t: ReturnType<typeof testControl>, clock: ManualClock): Promise<{ f: Finding; jobId: string }> {
  const step = fixtureSteps[5]!;
  const r = {
    finding_id: `fnd_rcv${String(++n).padStart(5, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Recovery finding ${n}`,
    severity: 'S4',
    expected: 'e',
    actual: `actual ${n}`,
    reported_steps: 's',
    symptom_check: 'q?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: { act: null, symptom: { question: 'Is X shown?', answer: 'yes', explanation: 'y', image } },
  } as unknown as SuspectReport;
  const f = await t.ctl.findings.storeSuspect(r);
  await settle();
  const job = t.ctl.db.prepare("SELECT id FROM jobs WHERE kind = 'repro' AND finding_id = ? AND status = 'queued'").get(f.id) as
    | { id: string }
    | undefined;
  expect(job).toBeDefined();
  return { f: t.ctl.findings.get(f.id), jobId: job!.id };
}

/** The repro job reproduced on every attempt and ended. `handled: false` = control never saw the end (a crash). */
async function reproduceAll(t: ReturnType<typeof testControl>, clock: ManualClock, findingId: string, jobId: string, handled = true) {
  const job = t.ctl.store.job(jobId);
  t.ctl.store.putJob({ ...job, status: 'running', agent_id: null, started_at: clock.now().toISOString() });
  for (let i = 0; i < t.ctl.findingsFlow['d'].policy().repro_attempts; i++)
    await t.ctl.findings.storeReproResult(findingId, {
      id: `rep_${jobId.slice(-8)}${i}`,
      job_id: jobId,
      index: i,
      started_at: clock.now().toISOString(),
      ended_at: clock.now().toISOString(),
      outcome: 'reproduced',
      failed_at_step: null,
      vision_check: null,
    });
  const ended = { ...t.ctl.store.job(jobId), status: 'completed' as const, ended_at: clock.now().toISOString() };
  t.ctl.store.putJob(ended);
  if (handled) t.ctl.bus.publish(ended.project_id, { type: 'job.updated', job: ended });
  await settle();
}

describe('a verdict is never lost', () => {
  it('a throw in the step after "reproduced" (dedupe) is retried by the sweep, and the finding is confirmed', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const { f, jobId } = await suspect(t, clock);
    const dedupe = t.ctl.findingsFlow.dedupe;
    const find = dedupe.find.bind(dedupe);
    let fail = 1;
    dedupe.find = (async (...args: Parameters<typeof find>) => {
      if (fail-- > 0) throw new Error('embedder unavailable');
      return find(...args);
    }) as typeof find;
    await reproduceAll(t, clock, f.id, jobId);
    const stuck = t.ctl.findings.get(f.id);
    expect(stuck.status).toBe('reproduced');
    expect(stuck.history.at(-1)!.note).toMatch(/confirmation step failed: embedder unavailable; the sweep retries it/);

    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep();
    expect(t.ctl.findings.get(f.id).status).toBe('confirmed');
  });

  it('a verdict reached but not applied before a crash is applied at the next start', async () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-verdict-'));
    const dbPath = join(dir, 'control.db');
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock, dbPath);
    const { f, jobId } = await suspect(t, clock);
    // The verdict is reached, then the process dies before the finding moves.
    const findings = t.ctl.findings;
    const transition = findings.transition.bind(findings);
    findings.transition = ((id: string, to: Finding['status'], ...rest: unknown[]) => {
      if (to === 'reproduced') throw new Error('crash');
      return (transition as (...a: unknown[]) => Finding)(id, to, ...rest);
    }) as typeof findings.transition;
    await reproduceAll(t, clock, f.id, jobId);
    expect(findings.get(f.id).status).toBe('repro_running');
    t.ctl.db.close();
    open.splice(open.indexOf(t), 1);

    const t2 = control(clock, dbPath, false);
    await t2.ctl.findingsFlow.reconcile();
    expect(t2.ctl.findings.get(f.id).status).toBe('confirmed');
  });

  it('a repro job that ended while control was down is handled at the next start', async () => {
    dir = mkdtempSync(join(tmpdir(), 'rq-verdict-'));
    const dbPath = join(dir, 'control.db');
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock, dbPath);
    const { f, jobId } = await suspect(t, clock);
    await reproduceAll(t, clock, f.id, jobId, false);
    expect(t.ctl.findings.get(f.id).status).toBe('repro_running');
    t.ctl.db.close();
    open.splice(open.indexOf(t), 1);

    const t2 = control(clock, dbPath, false);
    t2.ctl.startFindingsSweep(); // what the server does at start
    await settle();
    expect(t2.ctl.findings.get(f.id).status).toBe('confirmed');
  });

  it('a verifying finding with no repro job left and nothing to apply ends inconclusive, so it is retried', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const { f, jobId } = await suspect(t, clock);
    t.ctl.findings.transition(f.id, 'repro_running', 'control');
    // The job is gone without a trace in the layers (e.g. its row was lost).
    t.ctl.db.prepare('DELETE FROM repro_layer_jobs WHERE job_id = ?').run(jobId);
    t.ctl.store.putJob({ ...t.ctl.store.job(jobId), status: 'failed', ended_at: clock.now().toISOString() });

    await t.ctl.findingsFlow.sweep();
    expect(t.ctl.findings.get(f.id).status).toBe('repro_running'); // too recent: it may still be starting
    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep();
    const g = t.ctl.findings.get(f.id);
    expect(g.status).toBe('inconclusive');
    expect(g.inconclusive_reason).toMatch(/^verification lost: no repro job is running/);
  });

  it('a scheduler throw while a repro job is queued leaves the job and its hypothesis consistent', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const tick = t.ctl.runs.tick.bind(t.ctl.runs);
    let fail = 1;
    t.ctl.runs.tick = () => {
      if (fail-- > 0) throw new Error('scheduler bug');
      tick();
    };
    const { f, jobId } = await suspect(t, clock);
    const g = t.ctl.findings.get(f.id);
    expect(g.status).toBe('repro_queued');
    expect(g.repro_analysis).toMatchObject({ status: 'running', stage: 'full' });
    expect(t.ctl.findingsFlow.layers.layerJob(jobId)).toMatchObject({ layer: 'full', done: 0 });
    expect(t.ctl.store.job(jobId).status).toBe('queued'); // the next tick places it
  });
});
