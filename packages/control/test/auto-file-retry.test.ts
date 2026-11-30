// Auto-filing a confirmed finding can fail (GitHub down, rate limit, no network). The failure is visible on
// the finding, a temporary one is retried by the sweep with a growing wait, and a lasting one (bad token, no access)
// says what to do instead of being retried forever.
import type { Finding, SuspectReport } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { ControlError } from '../src/util/errors.js';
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

type IssueLink = NonNullable<Finding['issue']>;

const link: IssueLink = {
  repo: 'acme/app',
  number: 7,
  url: 'https://github.com/acme/app/issues/7',
  evidence_commit_sha: 'a'.repeat(40),
  evidence_paths: [],
  seen_again_count: 0,
  last_seen_again_comment_at: null,
};

const gh502 = () =>
  new ControlError('unavailable', 'GitHub: GitHub had an error while creating the issue (502 Bad Gateway)', { github_status: 502 });
const gh401 = () =>
  new ControlError('unavailable', 'GitHub: the token for acme/app was rejected (401 Bad credentials)', { github_status: 401 });
const offline = () =>
  new ControlError('unavailable', "GitHub: can't reach api.github.com (fetch failed): check the control server's network");

/** A control whose project auto-files, with a filer that throws `failures` errors, then files. */
function control(clock: ManualClock, failures: (() => Error)[]) {
  const t = testControl({ clock });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
  const p = t.ctl.store.project('prj_taskboard');
  t.ctl.store.putProject({
    ...p,
    github: { repo: 'acme/app', evidence_branch: 'rover-evidence', labels: ['rover'], token_ref: 'env:GITHUB_TOKEN', auto_file: true },
  });
  const calls: string[] = [];
  // biome-ignore lint/complexity/useLiteralKeys: reaches the private filer to stub it; bracket access is allowed for private members.
  const filer = t.ctl.findingsFlow['d'].filer;
  filer.file = (async (_p: unknown, f: Finding) => {
    calls.push(f.id);
    const next = failures.shift();
    if (next) throw next();
    return link;
  }) as typeof filer.file;
  open.push(t);
  return { t, calls };
}

let n = 0;
async function confirmedFinding(t: ReturnType<typeof testControl>, clock: ManualClock): Promise<string> {
  const step = fixtureSteps[5]!;
  const r = {
    finding_id: `fnd_afr${String(++n).padStart(5, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Auto-file finding ${n}`,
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
  const job = t.ctl.db.prepare("SELECT id FROM jobs WHERE kind = 'repro' AND finding_id = ? AND status = 'queued'").get(f.id) as {
    id: string;
  };
  const j = t.ctl.store.job(job.id);
  t.ctl.store.putJob({ ...j, status: 'running', agent_id: null, started_at: clock.now().toISOString() });
  for (let i = 0; i < t.ctl.settings.get().findings.repro_attempts; i++)
    await t.ctl.findings.storeReproResult(f.id, {
      id: `rep_${job.id.slice(-8)}${i}`,
      job_id: job.id,
      index: i,
      started_at: clock.now().toISOString(),
      ended_at: clock.now().toISOString(),
      outcome: 'reproduced',
      failed_at_step: null,
      vision_check: null,
    });
  const ended = { ...t.ctl.store.job(job.id), status: 'completed' as const, ended_at: clock.now().toISOString() };
  t.ctl.store.putJob(ended);
  t.ctl.bus.publish(ended.project_id, { type: 'job.updated', job: ended });
  await settle();
  return f.id;
}

describe('auto-filing failures', () => {
  it('a temporary GitHub failure is shown on the finding and retried by the sweep with a growing wait', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const { t, calls } = control(clock, [gh502, offline]);
    const id = await confirmedFinding(t, clock);
    let f = t.ctl.findings.get(id);
    expect(f.status).toBe('confirmed');
    expect(f.history.at(-1)!.note).toMatch(/^issue filing failed \(attempt 1 of 5\): GitHub: .*502.*; the sweep retries it in 10 min$/);
    expect(calls).toHaveLength(1);

    await t.ctl.findingsFlow.sweep(); // too early
    expect(calls).toHaveLength(1);
    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep(); // second attempt: no network
    f = t.ctl.findings.get(id);
    expect(calls).toHaveLength(2);
    expect(f.history.at(-1)!.note).toMatch(/^issue filing failed \(attempt 2 of 5\): .*can't reach.*; the sweep retries it in 20 min$/);

    clock.advance(11 * 60_000);
    await t.ctl.findingsFlow.sweep(); // the wait doubled: not yet
    expect(calls).toHaveLength(2);
    clock.advance(10 * 60_000);
    await t.ctl.findingsFlow.sweep();
    f = t.ctl.findings.get(id);
    expect(calls).toHaveLength(3);
    expect(f.status).toBe('filed');
    expect(f.issue?.number).toBe(7);
  });

  it('a lasting failure (bad token) is shown with what to do, and is not retried', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const { t, calls } = control(clock, [gh401]);
    const id = await confirmedFinding(t, clock);
    const f = t.ctl.findings.get(id);
    expect(f.status).toBe('confirmed');
    expect(f.history.at(-1)!.note).toMatch(/^issue filing failed: GitHub: the token .*401.*; fix it, then use Create GitHub issue$/);
    clock.advance(60 * 60_000);
    await t.ctl.findingsFlow.sweep();
    expect(calls).toHaveLength(1);
  });

  it('gives up after 5 temporary failures and says so', async () => {
    const clock = new ManualClock('2026-11-24T10:00:00.000Z');
    const { t, calls } = control(clock, [gh502, gh502, gh502, gh502, gh502, gh502]);
    const id = await confirmedFinding(t, clock);
    for (let i = 0; i < 8; i++) {
      clock.advance(200 * 60_000);
      await t.ctl.findingsFlow.sweep();
    }
    expect(calls).toHaveLength(5);
    const f = t.ctl.findings.get(id);
    expect(f.status).toBe('confirmed');
    expect(f.history.at(-1)!.note).toMatch(
      /^issue filing failed \(attempt 5 of 5\): .*; no more automatic retries: use Create GitHub issue$/,
    );
  });
});
