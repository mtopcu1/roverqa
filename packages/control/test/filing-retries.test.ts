// Filing against a real-world GitHub: lost responses and concurrent evidence commits never cost an issue or add one.
import type { Finding, SuspectReport } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noopFindingsFlow } from '../src/findings/findings.js';
import type { FetchLike } from '../src/github/client.js';
import { GitHubClient } from '../src/github/client.js';
import { IssueFiler } from '../src/github/filer.js';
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
/** The GitHub transport control uses; a test can swap it (default: the mock). */
let transport: FetchLike;
beforeEach(() => {
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  gh = new GitHubMock();
  transport = gh.fetch;
  clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock, githubFetch: (url, init) => transport(url, init) });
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
    finding_id: `fnd_file${String(++n).padStart(4, '0')}`,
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

describe('filing retries', () => {
  it('retrying a filing whose create-issue response was lost does not open a second issue', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const f = await t.ctl.findings.storeSuspect(report());
    setStatus(f.id, 'confirmed');
    t.ctl.findings.flow = t.ctl.findingsFlow;
    // GitHub creates the issue but the answer never arrives (502 from a proxy / gateway timeout).
    let lose = true;
    const flaky: FetchLike = async (url, init) => {
      const res = await gh.fetch(url, init);
      if (lose && init.method === 'POST' && new URL(url).pathname.endsWith('/issues')) {
        lose = false;
        return { status: 502, ok: false, json: async () => ({}), text: async () => '{"message":"Bad Gateway"}' };
      }
      return res;
    };
    transport = flaky;

    await expect(t.ctl.findings.action(f.id, 'file_issue', null)).rejects.toThrow(/502/);
    expect(t.ctl.findings.get(f.id).status).toBe('confirmed');
    // The user clicks "File issue" again, as the error message says.
    await t.ctl.findings.action(f.id, 'file_issue', null);
    expect(gh.issues.map((i) => i.number)).toEqual([1]);
    const filed = t.ctl.findings.get(f.id);
    expect(filed.status).toBe('filed');
    expect(filed.issue?.number).toBe(1);
    // The issue links the evidence commit the retry made.
    expect(gh.issues[0]!.body).toContain(filed.issue!.evidence_commit_sha.slice(0, 12));
  });
});

describe('evidence branch', () => {
  /** GitHub's real ref semantics: a ref update must be a fast-forward, a ref can be created once. */
  function strictRefs(mock: GitHubMock): FetchLike {
    return async (url, init) => {
      const p = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : undefined;
      const ref = /\/git\/refs\/heads\/(.+)$/.exec(p);
      if (init.method === 'PATCH' && ref) {
        const cur = mock.refs.get(ref[1]!);
        if (cur && !mock.commits.get(body.sha)?.parents.includes(cur))
          return { status: 422, ok: false, json: async () => ({}), text: async () => '{"message":"Update is not a fast forward"}' };
      }
      if (init.method === 'POST' && p.endsWith('/git/refs') && mock.refs.has(body.ref.replace('refs/heads/', '')))
        return { status: 422, ok: false, json: async () => ({}), text: async () => '{"message":"Reference already exists"}' };
      return mock.fetch(url, init);
    };
  }

  it('two findings filed at the same time both get their issue', async () => {
    const filer = new IssueFiler({
      github: { client: (g) => new GitHubClient('test-token', g.repo, strictRefs(gh)), forTarget: async () => ({}) as never },
      readBlob: () => Buffer.from('png'),
      now: () => clock.now(),
    });
    const project = { ...b.project, github: { ...b.project.github!, labels: ['rover'] } };
    const base = b.findings.find((x) => x.status === 'filed')!;
    const one = { ...base, id: 'fnd_conc0001', issue: null, status: 'confirmed' as const };
    const two = { ...base, id: 'fnd_conc0002', issue: null, status: 'confirmed' as const };
    // The branch already exists (an earlier filing).
    await filer.file(project, { ...base, id: 'fnd_conc0000', issue: null }, null);

    const results = await Promise.allSettled([filer.file(project, one, null), filer.file(project, two, null)]);
    expect(results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok'))).toEqual(['ok', 'ok']);
    expect(gh.issues).toHaveLength(3);
  });
});
