// Handling the end of a repro job is all or nothing: the layer job is marked handled in the same transaction as the
// verdict and the analysis it produced. A throw part-way leaves it unhandled, so the sweep handles it again; a handler
// that keeps throwing ends the verification with that error, and the analysis is closed too.
import type { Finding, SuspectReport } from '@roverqa/shared';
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

let n = 0;
async function suspect(t: ReturnType<typeof testControl>, clock: ManualClock): Promise<{ f: Finding; jobId: string }> {
  const step = fixtureSteps[5]!;
  const r = {
    finding_id: `fnd_atm${String(++n).padStart(5, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Atomic finding ${n}`,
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

/** Every attempt reached the trigger without the symptom, and the job ended. */
async function notReproduced(t: ReturnType<typeof testControl>, clock: ManualClock, findingId: string, jobId: string) {
  const job = t.ctl.store.job(jobId);
  t.ctl.store.putJob({ ...job, status: 'running', agent_id: null, started_at: clock.now().toISOString() });
  for (let i = 0; i < t.ctl.findingsFlow['d'].policy().repro_attempts; i++)
    await t.ctl.findings.storeReproResult(findingId, {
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
  const ended = { ...t.ctl.store.job(jobId), status: 'completed' as const, ended_at: clock.now().toISOString() };
  t.ctl.store.putJob(ended);
  t.ctl.bus.publish(ended.project_id, { type: 'job.updated', job: ended });
  await settle();
}

/** The analysis save after a job ends throws `times` times (a bug in the follow-up step). */
function failAnalysisSave(t: ReturnType<typeof testControl>, times: number) {
  const layers = t.ctl.findingsFlow.layers;
  const onJob = layers.onJob.bind(layers);
  let handling = false;
  layers.onJob = (job) => {
    handling = true;
    try {
      return onJob(job);
    } finally {
      handling = false;
    }
  };
  const findings = t.ctl.findings;
  const patch = findings.patch.bind(findings);
  let left = times;
  findings.patch = ((id: string, p: Parameters<typeof patch>[1]) => {
    if (handling && 'repro_analysis' in p && p.repro_analysis?.status === 'done' && left-- > 0) throw new Error('analysis save failed');
    return patch(id, p);
  }) as typeof findings.patch;
}

describe('the end of a repro job is handled all or nothing', () => {
  it('a throw after the job end leaves it unhandled, and the sweep applies the real verdict', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const { f, jobId } = await suspect(t, clock);
    failAnalysisSave(t, 1);
    await notReproduced(t, clock, f.id, jobId);

    expect(t.ctl.findingsFlow.layers.layerJob(jobId)).toMatchObject({ done: 0 });

    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep();
    const g = t.ctl.findings.get(f.id);
    expect(g.status).toBe('not_reproduced');
    expect(g.repro_analysis?.status).toBe('done');
    expect(t.ctl.findingsFlow.layers.layerJob(jobId)).toMatchObject({ done: 1 });
  });

  it('a handler that keeps throwing ends the verification with its error and closes the analysis', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const t = control(clock);
    const { f, jobId } = await suspect(t, clock);
    failAnalysisSave(t, Number.POSITIVE_INFINITY);
    await notReproduced(t, clock, f.id, jobId);

    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep();
    const g = t.ctl.findings.get(f.id);
    expect(g.status).toBe('inconclusive');
    expect(g.inconclusive_reason).toMatch(/handling the end of repro job .* failed: Error: analysis save failed/);
    expect(g.repro_analysis?.status).toBe('done');
    // Handled now: the next sweep does not retry it again.
    expect(t.ctl.findingsFlow.layers.layerJob(jobId)).toMatchObject({ done: 1 });
  });
});
