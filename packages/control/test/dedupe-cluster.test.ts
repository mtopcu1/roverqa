// Clusters and their issue: one bug gets one issue, and every sighting of it is counted.
import type { Finding, SuspectReport } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noopFindingsFlow } from '../src/findings/findings.js';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';
import { GitHubMock } from './helpers/github-mock.js';

const b = fixtures();
const fixtureSteps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);
const image = fixtureSteps[3]!.screenshot_after;

let t: ReturnType<typeof testControl>;
let clock: ManualClock;
let gh: GitHubMock;
beforeEach(() => {
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  gh = new GitHubMock();
  clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock, githubFetch: gh.fetch });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
});
afterEach(() => {
  t.close();
  vi.unstubAllEnvs();
});

let n = 0;
function report(over: Partial<SuspectReport> = {}): SuspectReport {
  const step = fixtureSteps[5]!;
  return {
    finding_id: `fnd_clus${String(++n).padStart(4, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: 'Save button does nothing',
    severity: 'S3',
    expected: 'The dialog closes and the task is saved.',
    actual: 'Clicking Save leaves the dialog open with no message.',
    reported_steps: 'Opened a task and clicked Save.',
    symptom_check: 'Is the dialog still open after Save?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: { act: null, symptom: { question: 'Is the dialog still open?', answer: 'yes', explanation: 'yes', image } },
    ...over,
  };
}

const setStatus = (id: string, status: Finding['status']) =>
  t.ctl.db.prepare('UPDATE findings SET status = ? WHERE id = ?').run(status, id);
const issueLink = (number: number): NonNullable<Finding['issue']> => ({
  repo: 'example-org/taskboard',
  number,
  url: `https://github.com/example-org/taskboard/issues/${number}`,
  evidence_commit_sha: 'a'.repeat(40),
  evidence_paths: [],
  seen_again_count: 0,
  last_seen_again_comment_at: null,
});
const issuesCreated = () => gh.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issues')).length;

describe('duplicate GitHub issues', () => {
  it('an earlier report that reproduces after a later report of the same bug was filed does not open a second issue', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    t.ctl.store.putProject({ ...b.project, github: { ...b.project.github!, auto_file: true } });
    // A: reported first, its verification finishes last. B: same bug, reported 1 s later, verified and filed first.
    const a = await t.ctl.findings.storeSuspect(report());
    clock.advance(1000);
    const bFinding = await t.ctl.findings.storeSuspect(report());
    gh.issues.push({ number: 1, title: 'Save button does nothing', body: 'b', labels: ['rover'], state: 'open' });
    t.ctl.findings.patch(bFinding.id, { issue: issueLink(1) });
    setStatus(bFinding.id, 'filed');
    setStatus(a.id, 'reproduced');
    t.ctl.findings.flow = t.ctl.findingsFlow;

    // The path applyVerdict / conclude take once A's verdict is `reproduced`.
    // biome-ignore lint/suspicious/noExplicitAny: private step of the flow, called the way applyVerdict calls it.
    await (t.ctl.findingsFlow as any).afterReproduced(a.id);

    expect(issuesCreated()).toBe(0);
    expect(gh.issues).toHaveLength(1);
    expect(t.ctl.findings.get(a.id).status).toBe('duplicate');
  });
});

describe('seen-again bookkeeping', () => {
  it('two sightings of a filed bug arriving together both count, and the throttle allows one comment', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const head = await t.ctl.findings.storeSuspect(report());
    gh.issues.push({ number: 1, title: 'Save button does nothing', body: 'b', labels: ['rover'], state: 'open' });
    t.ctl.findings.patch(head.id, { issue: issueLink(1) });
    setStatus(head.id, 'filed');
    t.ctl.findings.flow = t.ctl.findingsFlow;
    clock.advance(1000);

    const [x, y] = await Promise.all([t.ctl.findings.storeSuspect(report()), t.ctl.findings.storeSuspect(report())]);
    // Let both triage chains finish.
    await vi.waitFor(() => {
      expect(t.ctl.findings.get(x.id).status).toBe('duplicate');
      expect(t.ctl.findings.get(y.id).status).toBe('duplicate');
    });

    const h = t.ctl.findings.get(head.id);
    expect(gh.comments).toHaveLength(1);
    expect(h.occurrences).toBe(3);
    expect(h.issue!.seen_again_count).toBe(2);
  });
});
