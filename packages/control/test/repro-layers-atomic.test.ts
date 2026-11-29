// Every write of the repro layers is all or nothing: starting a verification, building a replay's plan and handling
// a job end. A throw part-way leaves no layer row behind (the sweep's recovery can end the verification), and the
// findings it saved on the way are not published to the dashboard.
import type { Finding, Job, LiveEvent, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';

const b = fixtures();
const fixtureSteps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);
const image = fixtureSteps[3]!.screenshot_after;

const open: ReturnType<typeof testControl>[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
});

const settle = () => new Promise((r) => setTimeout(r, 30));

function control(clock: ManualClock) {
  const t = testControl({ clock });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  open.push(t);
  return t;
}

/** The next `times` new repro jobs fail to store (a stand-in for any throw while a layer job is queued). */
function failQueuedJobs(t: ReturnType<typeof testControl>, times: number) {
  const store = t.ctl.store;
  const putJob = store.putJob.bind(store);
  let left = times;
  store.putJob = (j: Job) => {
    if (j.kind === 'repro' && j.status === 'queued' && left > 0) {
      left--;
      throw new Error('job store failed');
    }
    putJob(j);
  };
}

let n = 0;
function report(clock: ManualClock): SuspectReport {
  const step = fixtureSteps[5]!;
  return {
    finding_id: `fnd_lat${String(++n).padStart(5, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Layer atomic ${n}`,
    severity: 'S4',
    expected: 'e',
    actual: `actual ${n}`,
    reported_steps: 's',
    symptom_check: 'q?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: { act: null, symptom: { question: 'Is X shown?', answer: 'yes', explanation: 'y', image } },
  } as unknown as SuspectReport;
}

function layerRows(t: ReturnType<typeof testControl>, findingId: string) {
  return t.ctl.db.prepare('SELECT job_id, done FROM repro_layer_jobs WHERE finding_id = ?').all(findingId) as {
    job_id: string;
    done: number;
  }[];
}

describe('repro layers: every write is all or nothing', () => {
  it('a throw while verify() queues the first job leaves no layer row, and the sweep ends the verification', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    failQueuedJobs(t, 1);
    const stored = await t.ctl.findings.storeSuspect(report(clock)).catch(() => null);
    await settle();
    const id = stored?.id ?? `fnd_lat${String(n).padStart(5, '0')}`;
    expect(t.ctl.findings.get(id).status).toBe('repro_queued');
    // Nothing points at a job that was never stored.
    expect(layerRows(t, id)).toEqual([]);

    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep();
    const g = t.ctl.findings.get(id);
    expect(g.status).toBe('inconclusive');
    expect(g.inconclusive_reason).toMatch(/verification (lost|failed)/);
  });

  it('a verification whose layer row points at a missing job can still be stopped', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f: Finding = await t.ctl.findings.storeSuspect(report(clock));
    await settle();
    const [row] = layerRows(t, f.id);
    expect(row).toBeDefined();
    // A row left by an older control (before the writes were atomic): its job is gone.
    t.ctl.db.pragma('foreign_keys = OFF');
    t.ctl.db.prepare('DELETE FROM jobs WHERE id = ?').run(row!.job_id);
    t.ctl.db.pragma('foreign_keys = ON');
    const stopped = t.ctl.findingsFlow.layers.stopVerification(f.id, 'test stop');
    expect(stopped.repro_analysis?.status).toBe('done');
    expect(layerRows(t, f.id)).toEqual([{ job_id: row!.job_id, done: 1 }]);
  });

  it('a job end that rolls back publishes no finding.updated', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const f: Finding = await t.ctl.findings.storeSuspect(report(clock));
    await settle();
    const jobId = (
      t.ctl.db.prepare("SELECT id FROM jobs WHERE kind = 'repro' AND finding_id = ? AND status = 'queued'").get(f.id) as { id: string }
    ).id;
    const job = t.ctl.store.job(jobId);
    t.ctl.store.putJob({ ...job, status: 'running', agent_id: null, started_at: clock.now().toISOString() });
    // biome-ignore lint/complexity/useLiteralKeys: reads the private pipeline deps for the policy; bracket access is allowed for private members.
    for (let i = 0; i < t.ctl.findingsFlow['d'].policy().repro_attempts; i++)
      await t.ctl.findings.storeReproResult(f.id, {
        id: `rep_${jobId.slice(-8)}${i}`,
        job_id: jobId,
        index: i,
        started_at: clock.now().toISOString(),
        ended_at: clock.now().toISOString(),
        outcome: 'not_reproduced',
        failed_at_step: null,
        vision_check: null,
      });
    await settle();
    const before = t.ctl.findings.get(f.id).repro_analysis;
    // The replay did not reproduce; the analysis is saved on the way, then the closing save throws: all rolls back.
    const findings = t.ctl.findings;
    const patch = findings.patch.bind(findings);
    findings.patch = ((id: string, ...rest: Parameters<typeof patch> extends [string, ...infer R] ? R : never) => {
      if (rest[0].repro_analysis?.status === 'done') throw new Error('analysis save failed');
      return patch(id, ...rest);
    }) as typeof findings.patch;
    const seen: LiveEvent[] = [];
    const off = t.ctl.bus.subscribe(f.project_id, (e) => {
      if (e.type === 'finding.updated' && e.finding.id === f.id) seen.push(e);
    });
    const ended = { ...t.ctl.store.job(jobId), status: 'completed' as const, ended_at: clock.now().toISOString() };
    expect(() => t.ctl.findingsFlow.layers.onJob(ended)).toThrow('analysis save failed');
    off();
    expect(seen).toEqual([]);
    expect(t.ctl.findings.get(f.id).repro_analysis).toEqual(before);
    expect(t.ctl.findingsFlow.layers.layerJob(jobId)).toMatchObject({ done: 0 });
  });
});
