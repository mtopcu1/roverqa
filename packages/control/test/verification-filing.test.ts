// A lead from suspect to issue, at control level, through the default verification engine and a fake GitHub
// (docs/reference/findings.md#verification-boundary): round 1 reproduces once (flaky), the sweep retries it, round 2
// reproduces every time, the finding is confirmed and filed automatically. The issue reads the engine's report: the
// round that confirmed it, and the same steps as the repro PDF committed with it.
import type { Finding, Job, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';
import { GitHubMock } from './helpers/github-mock.js';

const b = fixtures();
const steps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);
const image = steps[3]!.screenshot_after;

const open: ReturnType<typeof testControl>[] = [];
afterEach(() => {
  for (const t of open.splice(0)) t.close();
  vi.unstubAllEnvs();
});

function control(clock: ManualClock, gh: GitHubMock) {
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  const t = testControl({ clock, githubFetch: gh.fetch });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  const p = t.ctl.store.project('prj_taskboard');
  t.ctl.store.putProject({
    ...p,
    github: { repo: 'acme/app', evidence_branch: 'rover-evidence', labels: ['rover'], token_ref: 'env:GITHUB_TOKEN', auto_file: true },
  });
  open.push(t);
  return t;
}

function report(clock: ManualClock): SuspectReport {
  const step = steps[5]!;
  return {
    finding_id: 'fnd_vf000001',
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: 'The board shows no tasks after saving',
    severity: 'S3',
    expected: 'The new task is on the board',
    actual: 'The board is empty',
    reported_steps: 'Create a task and save it',
    symptom_check: 'Is the board empty?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: { act: null, symptom: { question: 'Is the board empty?', answer: 'yes', explanation: 'y', image } },
  } as unknown as SuspectReport;
}

const queuedJob = (t: ReturnType<typeof testControl>, f: Finding): Job | null => {
  const row = t.ctl.db
    .prepare("SELECT id FROM jobs WHERE kind = 'repro' AND finding_id = ? AND status = 'queued' ORDER BY created_at DESC")
    .get(f.id) as { id: string } | undefined;
  return row ? t.ctl.store.job(row.id) : null;
};

/** One verification round as an agent runs it: the queued repro job starts, stores its attempts and completes. */
async function round(t: ReturnType<typeof testControl>, clock: ManualClock, f: Finding, outcomes: ('reproduced' | 'not_reproduced')[]) {
  await vi.waitFor(() => expect(queuedJob(t, f)).not.toBeNull());
  const job = queuedJob(t, f)!;
  // The engine plans the replay: the confirming full path, on a fresh app.
  expect(t.ctl.findingsFlow.reproAssignment(job)).toMatchObject({ finding_id: f.id, purpose: 'confirm' });
  const running: Job = { ...job, status: 'running', started_at: clock.now().toISOString() };
  t.ctl.store.putJob(running);
  t.ctl.bus.publish(job.project_id, { type: 'job.updated', job: running });
  for (const [i, outcome] of outcomes.entries())
    await t.ctl.findings.storeReproResult(f.id, {
      id: `rep_${job.id.slice(-8)}${i}`,
      job_id: job.id,
      index: i,
      started_at: clock.now().toISOString(),
      ended_at: clock.now().toISOString(),
      outcome,
      failed_at_step: null,
      vision_check: null,
    });
  const ended: Job = { ...running, status: 'completed', ended_at: clock.now().toISOString() };
  t.ctl.store.putJob(ended);
  t.ctl.bus.publish(job.project_id, { type: 'job.updated', job: ended });
  return job;
}

describe('verdict, confirmation and filing through the verification engine', () => {
  it('a retried lead is confirmed by its second round and filed with that round and the PDF path', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const gh = new GitHubMock();
    const t = control(clock, gh);
    const attempts = t.ctl.settings.get().findings.repro_attempts;
    const f = await t.ctl.findings.storeSuspect(report(clock));

    // Round 1: reproduced once of `attempts` (fewer than the confirmation needs): flaky, nothing filed.
    await round(t, clock, f, ['reproduced', ...Array<'not_reproduced'>(attempts - 1).fill('not_reproduced')]);
    await vi.waitFor(() => expect(t.ctl.findings.get(f.id).status).toBe('flaky'));
    expect(gh.issues).toHaveLength(0);

    // The sweep retries it after the wait; round 2 reproduces every time.
    clock.advance((t.ctl.settings.get().findings.retry_unconfirmed_after_hours + 1) * 3_600_000);
    await t.ctl.findingsFlow.sweep();
    expect(t.ctl.findings.get(f.id).status).toBe('repro_queued');
    const second = await round(t, clock, f, Array<'reproduced'>(attempts).fill('reproduced'));
    await vi.waitFor(() => expect(t.ctl.findings.get(f.id).status).toBe('filed'));

    const filed = t.ctl.findings.get(f.id);
    expect(filed.history.map((h) => h.to)).toEqual(
      expect.arrayContaining(['repro_queued', 'repro_running', 'flaky', 'reproduced', 'confirmed', 'filed']),
    );
    expect(filed.repro_attempts).toHaveLength(2 * attempts);
    const shown = t.ctl.findingsFlow.engine.report(filed);
    expect(shown.attempts.every((a) => a.job_id === second.id)).toBe(true);

    // The issue: the confirming round, not every attempt (that would read `attempts + 1` / `2 * attempts`).
    expect(gh.issues).toHaveLength(1);
    const issue = gh.issues[0]!;
    expect(issue.body).toContain(`| Reproduced | ${attempts} / ${attempts} on a fresh app`);
    expect(issue.labels).toEqual(expect.arrayContaining(['rover', 'severity:S3']));
    expect(issue.labels).not.toContain('rover:flaky');
    expect(filed.issue).toMatchObject({ repo: 'acme/app', number: issue.number });

    // Its steps are the report's path, and so are the repro PDF's, committed with the evidence.
    const pdf = t.ctl.reproPdf.input(filed);
    expect(pdf.steps.slice(0, -1)).toHaveLength(shown.path.length);
    const stepLines = issue.body.split('### Steps to reproduce\n')[1]!.split('\n\n')[0]!.split('\n');
    expect(stepLines).toHaveLength(shown.path.length);
    const files = gh.filesAt(filed.issue!.evidence_commit_sha);
    expect([...files.keys()]).toContain(`rover/${f.id}/repro.pdf`);
  });
});
