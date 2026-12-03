// Findings flow end to end against a scripted fake agent over the real protocol, with a mocked GitHub API:
// gate → known limit → repro job (plan from the recorded steps) → verdict → dedupe → evidence branch + issue.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentSession,
  ControlMessage,
  Finding,
  FindingStatus,
  ImageRef,
  ScreenObservation,
  Step,
  SuspectReport,
} from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedFixturesDir } from '../src/fixtures.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { GitHubMock } from './helpers/github-mock.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Assign = Extract<ControlMessage, { type: 'job.assign' }>;
let srv: Srv;
let gh: GitHubMock;
let agent: FakeAgent;

const SESSION = 'ses_findflow1';
const blob = (sha: string) => readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));

beforeEach(async () => {
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  gh = new GitHubMock();
  srv = await serverControl({ githubFetch: gh.fetch });
  // This file covers the full recorded path (the last safety net); the layers have their own suite.
  const findings = srv.control.settings.get().findings;
  srv.control.settings.update({ findings: { ...findings, repro_layers: { ...findings.repro_layers, enabled: false } } });
});
afterEach(async () => {
  await agent?.close();
  await srv.cleanup();
  vi.unstubAllEnvs();
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(srv.url + path, {
    method,
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // biome-ignore lint/suspicious/noExplicitAny: shapes are validated by the contract tests.
  return { status: res.status, body: (await res.json()) as any };
};

/** Resolves when the finding reaches one of `statuses` (event-driven, no polling). */
function waitFinding(id: string, ...statuses: FindingStatus[]): Promise<Finding> {
  const ctl = srv.control;
  return new Promise((resolve) => {
    const check = () => {
      try {
        const f = ctl.findings.get(id);
        if (statuses.includes(f.status)) {
          off();
          resolve(f);
        }
      } catch {
        // not stored yet
      }
    };
    const off = ctl.bus.subscribe('prj_taskboard', (e) => {
      if (e.type === 'finding.updated' && e.finding.id === id) check();
    });
    check();
  });
}

/** Discovery job with 10 recorded steps (observations + screenshots uploaded). Returns the steps sent. */
async function exploreSteps(file_issues: boolean | null = null): Promise<{ jobId: string; steps: Step[] }> {
  const run = await api('POST', '/api/v1/projects/prj_taskboard/runs', {
    fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
    file_issues,
  });
  agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
  await agent.connect();
  const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Assign;
  const job = assign.payload.job;
  agent.durable('job.accepted', { job_id: job.id });
  const session: AgentSession = {
    ...fixtures().sessions.find((s) => s.id === 'ses_run1a1')!,
    id: SESSION,
    job_id: job.id,
    agent_id: agent.agentId!,
    ended_at: null,
    end_reason: null,
  };
  agent.durable('session.started', { session });
  const b = fixtures();
  const steps = b.steps
    .filter((s) => s.session_id === 'ses_run1a1')
    .sort((a, c) => a.seq - c.seq)
    .slice(0, 10)
    .map((s) => ({ ...s, job_id: job.id, run_id: run.body.id, session_id: SESSION }));
  let last = 0;
  for (const s of steps) {
    const obs: ScreenObservation[] = b.observations.filter((o) => o.step_id === s.id).map((o) => ({ ...o, session_id: SESSION }));
    for (const sha of new Set([...obs.map((o) => o.image.sha256), s.screenshot_after.sha256])) await agent.putBlob(sha, blob(sha));
    for (const o of obs) agent.durable('observation', { observation: o });
    last = agent.durable('step', { step: s });
  }
  await agent.acked(last);
  return { jobId: job.id, steps };
}

let fn = 0;
function suspect(steps: Step[], over: Partial<SuspectReport> & { gate?: SuspectReport['gate'] } = {}): SuspectReport {
  const last = steps.at(-1)!;
  const image: ImageRef = {
    ...last.screenshot_after,
    crop_of: { sha256: last.screenshot_after.sha256, rect: { left: 10, top: 10, width: 200, height: 80 } },
  };
  return {
    finding_id: `fnd_flow${String(++fn).padStart(4, '0')}`,
    project_id: 'prj_taskboard',
    job_id: last.job_id,
    session_id: SESSION,
    step_id: last.id,
    screen_id: last.screen_at_capture.screen_id,
    title: 'Task counter in the footer is off by one',
    severity: 'S3',
    expected: 'The footer shows the number of tasks in the list.',
    actual: 'The footer counter shows one task more than the list contains.',
    reported_steps: 'Opened the board and counted the tasks.',
    symptom_check: 'Does the footer counter show a number one higher than the visible task rows?',
    evidence: [{ kind: 'screenshot', image: last.screenshot_after, step_id: last.id, caption: 'board' }],
    reported_at: new Date().toISOString(),
    gate: {
      act: { step_id: last.id, verification: { outcome: 'local', verified: true, method: 'pixel', retried: false, note: null } },
      symptom: {
        question: 'Does the footer counter show a number one higher?',
        answer: 'yes',
        explanation: 'It reads 41 for 40 rows.',
        image,
      },
    },
    ...over,
  };
}

async function finishJob(jobId: string): Promise<void> {
  await agent.acked(agent.durable('job.status', { job_id: jobId, status: 'completed', detail: 'done' }));
}

/** Play a repro job: accept, send one attempt per outcome, complete. */
async function playRepro(outcomes: ('reproduced' | 'not_reproduced' | 'path_failed' | 'error')[]): Promise<Assign['payload']> {
  const a = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
  agent.received = agent.received.filter((m) => m !== a);
  const p = a.payload;
  agent.durable('job.accepted', { job_id: p.job.id });
  agent.durable('job.status', { job_id: p.job.id, status: 'running', detail: null });
  const image = p.repro!.path.at(-1)!.expected_after!;
  outcomes.forEach((outcome, index) => {
    const at = new Date().toISOString();
    agent.durable('repro.result', {
      finding_id: p.repro!.finding_id,
      attempt: {
        id: `rep_${p.job.id.slice(4, 16)}${index}`,
        job_id: p.job.id,
        index,
        mode: 'replay',
        note: null,
        started_at: at,
        ended_at: at,
        outcome,
        failed_at_step: outcome === 'path_failed' ? 2 : null,
        vision_check:
          outcome === 'path_failed' || outcome === 'error'
            ? null
            : { question: p.repro!.symptom_check, answer: outcome === 'reproduced' ? 'yes' : 'no', explanation: 'checked', image },
      },
    });
  });
  await finishJob(p.job.id);
  return p;
}

describe('findings flow', () => {
  it('suspect → repro job with the recorded steps → confirmed → filed with evidence branch and issue', async () => {
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);

    // Two attempts showed it and none reached the trigger without it: confirmed.
    const plan = await playRepro(['reproduced', 'path_failed', 'reproduced']);
    // The plan replays the recorded act steps (exact actions) from the fresh start; the last is the trigger.
    const r = plan.repro!;
    expect(r.attempts).toBe(3);
    expect(r.path.map((p) => p.source_step_id)).toEqual(steps.filter((x) => x.tool !== 'look').map((x) => x.id));
    expect(r.path.at(-1)!.trigger).toBe(true);
    expect(r.path[2]!.actions![0]).toMatchObject({ action_type: 'Tap', center: expect.any(Array) });
    expect(r.path.filter((p) => p.expected_phash).length).toBeGreaterThan(5);
    expect(r.crop_hint?.rect).toEqual({ left: 10, top: 10, width: 200, height: 80 });
    expect(plan.persona.id).toBe('per_explorer');

    const confirmed = await waitFinding(s.finding_id, 'confirmed', 'flaky', 'not_reproduced', 'duplicate');
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.history.map((h) => h.to)).toEqual([
      'suspect',
      'repro_queued',
      'repro_running',
      'reproduced',
      'confirmed',
      'confirmed',
    ]);
    expect(confirmed.history.at(-1)!.note).toBe(
      'auto-file skipped: auto-file is off for this project (Settings → GitHub & issues); use Create GitHub issue',
    );
    expect(confirmed.history.find((h) => h.to === 'reproduced')!.note).toBe(
      'the full recorded path: 2/3 attempts reproduced, 1 did not reach the trigger',
    );
    expect(gh.calls).toHaveLength(0); // auto_file is off

    const filed = await api('POST', `/api/v1/findings/${s.finding_id}/actions`, { action: 'file_issue', note: null });
    expect(filed.status).toBe(200);
    expect(filed.body.status).toBe('filed');
    const issue = filed.body.issue;
    expect(issue.number).toBe(1);
    // Evidence: an orphan evidence branch with screenshots, the symptom crop, replay and report.
    expect(gh.refs.get('rover-evidence')).toBe(issue.evidence_commit_sha);
    const files = gh.filesAt(issue.evidence_commit_sha);
    const dir = `rover/${s.finding_id}`;
    expect([...files.keys()]).toEqual(
      expect.arrayContaining([`${dir}/symptom.png`, `${dir}/repro-1.png`, `${dir}/replay.json`, `${dir}/report.md`, `${dir}/repro.pdf`]),
    );
    // The full repro as one PDF, the same file the dashboard's "Download all as PDF" serves.
    expect(files.get(`${dir}/repro.pdf`)!.subarray(0, 5).toString()).toBe('%PDF-');
    expect(files.get(`${dir}/report.md`)!.toString()).toContain('[Full repro as PDF](repro.pdf)');
    expect([...files.keys()].filter((k) => k.startsWith(`${dir}/steps/`)).length).toBeGreaterThan(3);
    const replay = JSON.parse(files.get(`${dir}/replay.json`)!.toString());
    expect(replay.format).toBe('roverqa-replay/1');
    expect(replay.steps).toHaveLength(r.path.length);
    // Issue: steps, expected/actual, raw/<sha>/ image links, labels rover + severity.
    const body = gh.issues[0]!.body;
    expect(gh.issues[0]!.labels.slice(0, 2)).toEqual(['rover', 'severity:S3']);
    expect(gh.issues[0]!.title).toMatch(/^\[S3\] /);
    expect(body).toContain('### Steps to reproduce');
    expect(body).toContain('### Expected');
    expect(body).toContain(s.actual.replace(/\.$/, ''));
    expect(body).toContain(`https://github.com/example-org/taskboard/raw/${issue.evidence_commit_sha}/rover/${s.finding_id}/symptom.png`);
    expect(body).toContain('| Reproduced | 2 / 3 on a fresh app');
    expect(body).toContain('**Ids**: finding');
    expect(body).toContain(
      `**[Full repro as PDF](https://github.com/example-org/taskboard/raw/${issue.evidence_commit_sha}/rover/${s.finding_id}/repro.pdf)**`,
    );
    // Collapsed, inside the evidence section: the top of the issue keeps the approved format.
    expect(body.indexOf('Full repro as PDF')).toBeGreaterThan(body.indexOf('<summary><b>Evidence</b>'));
    expect([...gh.labels].slice(0, 2)).toEqual(['rover', 'severity:S3']);

    // The same bug reported again on the same screen: duplicate of the filed one, seen-again comment, count 2.
    const again = suspect(steps, {
      title: 'Footer task counter off by one',
      actual: 'The footer counter shows one more task than the list.',
    });
    agent.durable('finding.suspect', { suspect: again });
    const dup = await waitFinding(again.finding_id, 'duplicate', 'repro_queued');
    expect(dup.status).toBe('duplicate');
    expect(dup.duplicate_of).toBe(s.finding_id);
    const orig = srv.control.findings.get(s.finding_id);
    expect(orig.occurrences).toBe(2);
    expect(orig.issue!.seen_again_count).toBe(1);
    expect(gh.comments).toHaveLength(1);
    // A third report inside the throttle window counts but doesn't comment again.
    const third = suspect(steps);
    agent.durable('finding.suspect', { suspect: third });
    await waitFinding(third.finding_id, 'duplicate');
    expect(srv.control.findings.get(s.finding_id).occurrences).toBe(3);
    expect(gh.comments).toHaveLength(1);
  });

  it.each([
    [['reproduced', 'not_reproduced', 'not_reproduced'], 'flaky', 'the full recorded path: 1/3 attempts reproduced (fewer than needed)'],
    // Only attempts that reached the trigger say "not reproduced"; the broken one says nothing.
    [['not_reproduced', 'path_failed', 'not_reproduced'], 'not_reproduced', '2 attempts reached the trigger; none showed the symptom'],
    [['reproduced', 'reproduced', 'reproduced'], 'confirmed', 'the full recorded path: 3/3 attempts reproduced'],
    [['reproduced', 'error', 'reproduced'], 'confirmed', 'the full recorded path: 2/2 attempts reproduced'],
    // No attempt reached the trigger: inconclusive, never "not reproduced".
    [['path_failed', 'path_failed', 'path_failed'], 'inconclusive', 'the path never reached the trigger'],
  ] as const)('repro outcomes %j → %s', async (outcomes, status, note) => {
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    await playRepro([...outcomes]);
    const f = await waitFinding(s.finding_id, 'confirmed', 'flaky', 'not_reproduced', 'inconclusive');
    expect(f.status).toBe(status);
    expect(f.repro_attempts).toHaveLength(3);
    expect(f.history.find((h) => ['reproduced', 'flaky', 'not_reproduced', 'inconclusive'].includes(h.to))!.note).toBe(note);
    if (status === 'inconclusive') expect(f.inconclusive_reason).toBe(note);
  });

  it('auto-files when the project says so, and a GitHub failure leaves the finding confirmed', async () => {
    const p = srv.control.store.project('prj_taskboard');
    srv.control.store.putProject({ ...p, github: { ...p.github!, auto_file: true } });
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    gh.failOn.set('/issues', 502);
    await playRepro(['reproduced', 'reproduced', 'reproduced']);
    const f = await waitFinding(s.finding_id, 'confirmed', 'filed');
    // `confirmed` is set before auto-filing starts: wait until that attempt has hit the injected failure, or the
    // retry below races it (on a fast machine the auto-file then succeeds after failOn.clear()).
    await vi.waitFor(() => expect(gh.calls.some((c) => c.path.includes('/issues'))).toBe(true));
    expect(f.status).toBe('confirmed');
    expect(f.issue).toBeNull();
    gh.failOn.clear();
    // The user retries filing from the dashboard; the evidence branch is updated, not recreated.
    const firstHead = gh.refs.get('rover-evidence');
    const filed = await api('POST', `/api/v1/findings/${s.finding_id}/actions`, { action: 'file_issue', note: 'filed by hand' });
    expect(filed.body.status).toBe('filed');
    expect(gh.commits.get(gh.refs.get('rover-evidence')!)!.parents).toEqual([firstHead]);
    expect(gh.issues[0]!.body).toContain('> filed by hand');
  });

  it('records why auto-filing failed on the finding, and the sweep retries it with backoff', async () => {
    const p = srv.control.store.project('prj_taskboard');
    srv.control.store.putProject({ ...p, github: { ...p.github!, auto_file: true } });
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    gh.failOn.set('/issues', 502);
    await playRepro(['reproduced', 'reproduced', 'reproduced']);
    const failedNote = () =>
      srv.control.findings.get(s.finding_id).history.find((h) => h.note?.startsWith('issue filing failed (attempt 1 of 5): '));
    await vi.waitFor(() => expect(failedNote()).toBeTruthy());
    expect(failedNote()).toMatchObject({ from: 'confirmed', to: 'confirmed', actor: 'control' });
    expect(failedNote()!.note).toContain('GitHub');

    // Too soon for a retry: the sweep leaves it alone.
    gh.failOn.clear();
    await srv.control.findingsFlow.sweep();
    expect(srv.control.findings.get(s.finding_id).status).toBe('confirmed');
    // 15 minutes later the sweep files it.
    srv.control.db.prepare("UPDATE finding_events SET at = '2000-01-01T00:00:00.000Z' WHERE finding_id = ?").run(s.finding_id);
    await srv.control.findingsFlow.sweep();
    const f = srv.control.findings.get(s.finding_id);
    expect(f.status).toBe('filed');
    expect(f.history.at(-1)!.note).toBe(`issue #${f.issue!.number}`);
  });

  it('records why a confirmed finding was not auto-filed', async () => {
    const p = srv.control.store.project('prj_taskboard');
    srv.control.store.putProject({ ...p, github: { ...p.github!, auto_file: true } });
    const { jobId, steps } = await exploreSteps(false);
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    await playRepro(['reproduced', 'reproduced', 'reproduced']);
    await waitFinding(s.finding_id, 'confirmed');
    await vi.waitFor(() =>
      expect(srv.control.findings.get(s.finding_id).history.at(-1)!.note).toBe(
        'auto-file skipped: the run was launched with "File issues" off; use Create GitHub issue',
      ),
    );
  });

  it.each([
    [true, false, 'confirmed'],
    [false, true, 'filed'],
  ] as const)(
    "the run's own choice wins over the project default (auto_file %s, run file_issues %s → %s)",
    async (autoFile, fileIssues, status) => {
      const p = srv.control.store.project('prj_taskboard');
      srv.control.store.putProject({ ...p, github: { ...p.github!, auto_file: autoFile } });
      const { jobId, steps } = await exploreSteps(fileIssues);
      const s = suspect(steps);
      agent.durable('finding.suspect', { suspect: s });
      await waitFinding(s.finding_id, 'repro_queued');
      await finishJob(jobId);
      await playRepro(['reproduced', 'reproduced', 'reproduced']);
      const f = await waitFinding(s.finding_id, status);
      expect(f.status).toBe(status);
      expect(gh.issues).toHaveLength(status === 'filed' ? 1 : 0);
    },
  );

  async function confirmedManual(): Promise<string> {
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    await playRepro(['reproduced', 'reproduced', 'reproduced']);
    await waitFinding(s.finding_id, 'confirmed');
    return s.finding_id;
  }

  it('files into an empty repo: a root commit starts the evidence branch, then the issue is filed', async () => {
    gh.empty = true;
    const id = await confirmedManual();
    const filed = await api('POST', `/api/v1/findings/${id}/actions`, { action: 'file_issue', note: null });
    expect(filed.status).toBe(200);
    expect(filed.body.status).toBe('filed');
    const head = gh.refs.get('rover-evidence')!;
    const evidence = gh.commits.get(head)!;
    expect(evidence.parents).toHaveLength(1);
    const root = gh.commits.get(evidence.parents[0]!)!;
    expect(root.parents).toEqual([]);
    expect([...gh.filesAt(head).keys()]).toEqual(expect.arrayContaining(['rover/README.md', `rover/${id}/report.md`]));
    expect(gh.calls.find((c) => c.method === 'PUT')!.body).toMatchObject({ branch: 'rover-evidence' });
    expect(gh.issues).toHaveLength(1);
  });

  it.each([
    [401, 'unavailable', /token for .+ was rejected/],
    [403, 'unavailable', /no permission on .+the token needs Issues: read\/write and Contents: read\/write/],
    [404, 'unavailable', /no access to .+the token can see this repo/],
    [409, 'unavailable', /refused the change/],
    [422, 'unavailable', /rejected the request while creating the issue \(422/],
  ])('a GitHub %i while filing is a readable error, not "internal error"', async (status, code, message) => {
    const id = await confirmedManual();
    gh.failOn.set(status === 422 ? '/issues' : '/git/', status);
    const res = await api('POST', `/api/v1/findings/${id}/actions`, { action: 'file_issue', note: null });
    expect(res.body.error.code).toBe(code);
    expect(res.body.error.message).toMatch(/^GitHub: /);
    expect(res.body.error.message).toMatch(message);
    expect(res.body.error.message).not.toContain('test-token');
    expect(res.status).not.toBe(401); // 401 means "log in again" to the dashboard
    expect(srv.control.findings.get(id).status).toBe('confirmed');
  });

  async function autoFiled(): Promise<Finding> {
    const p = srv.control.store.project('prj_taskboard');
    srv.control.store.putProject({ ...p, github: { ...p.github!, auto_file: true } });
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    await playRepro(['reproduced', 'reproduced', 'reproduced']);
    return waitFinding(s.finding_id, 'filed');
  }

  it('issue sync: rover:intended → known_limit and a known limit; an open issue stays filed', async () => {
    const f = await autoFiled();
    const sync = () => api('POST', '/api/v1/projects/prj_taskboard/findings/sync-issues');
    expect((await sync()).body).toEqual({ checked: 1, intended: 0, finished: 0, errors: [] });
    expect(srv.control.findings.get(f.id).status).toBe('filed');
    expect(srv.control.findings.get(f.id).issue).toMatchObject({ state: 'open', labels: expect.arrayContaining(['rover']) });

    gh.issues[0]!.labels.push('rover:intended');
    gh.issues[0]!.state = 'closed';
    expect((await sync()).body).toEqual({ checked: 1, intended: 1, finished: 0, errors: [] });
    const after = srv.control.findings.get(f.id);
    expect(after.status).toBe('known_limit');
    expect(after.history.at(-1)!.note).toBe('issue #1 labelled rover:intended');
    expect(srv.control.store.project('prj_taskboard').known_limits).toContain(f.title);
    // Nothing left to check; a second sync is a no-op.
    expect((await sync()).body).toEqual({ checked: 0, intended: 0, finished: 0, errors: [] });
  });

  it('issue sync: closed without the label → finished; GitHub errors are reported per finding', async () => {
    const f = await autoFiled();
    gh.failOn.set('/issues/1', 502);
    const failed = await api('POST', '/api/v1/projects/prj_taskboard/findings/sync-issues');
    expect(failed.body.errors).toHaveLength(1);
    expect(srv.control.findings.get(f.id).status).toBe('filed');
    gh.failOn.clear();
    gh.issues[0]!.state = 'closed';
    await srv.control.findingsFlow.syncAllIssues();
    expect(srv.control.findings.get(f.id).status).toBe('finished');
    expect(srv.control.store.project('prj_taskboard').known_limits).not.toContain(f.title);
  });

  it('a repro job that cannot be assigned fails on its own; the agent stays connected', async () => {
    const { jobId, steps } = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    const p = srv.control.store.project('prj_taskboard');
    srv.control.store.putProject({ ...p, personas: [] });
    await finishJob(jobId);
    // A lost job is not evidence: inconclusive with the reason, and retryable.
    const f = await waitFinding(s.finding_id, 'inconclusive', 'not_reproduced');
    expect(f.status).toBe('inconclusive');
    expect(f.inconclusive_reason).toBeTruthy();
    expect(agent.connected).toBe(true);
    expect(agent.closeCode).toBeNull();
  });

  it('closes suspects matching a known limit without a repro job', async () => {
    const { steps } = await exploreSteps();
    const s = suspect(steps, {
      title: 'Password reset email never arrives',
      actual: 'After requesting a password reset no email is sent in demo mode.',
    });
    agent.durable('finding.suspect', { suspect: s });
    const f = await waitFinding(s.finding_id, 'known_limit', 'repro_queued');
    expect(f.status).toBe('known_limit');
    expect(f.history.at(-1)!.note).toContain('Password reset emails are not sent in demo mode.');
    expect(srv.control.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get()).toEqual({ n: 0 });
  });

  it('stores gate failures as rejected_at_gate with the reason, and the user can override', async () => {
    const { steps } = await exploreSteps();
    const last = steps.at(-1)!;
    const base = suspect(steps);
    const cases: [SuspectReport, string][] = [
      [{ ...suspect(steps), gate: undefined }, 'no gate evidence'],
      [suspect(steps, { gate: { act: base.gate!.act, symptom: null } }), 'no symptom check'],
      [
        suspect(steps, {
          gate: { act: base.gate!.act, symptom: { ...base.gate!.symptom!, answer: 'no', explanation: 'counter matches' } },
        }),
        'answered "no": counter matches',
      ],
      [
        suspect(steps, {
          gate: {
            act: {
              step_id: last.id,
              verification: { outcome: 'inert', verified: false, method: 'pixel', retried: false, note: 'nothing changed' },
            },
            symptom: base.gate!.symptom,
          },
        }),
        'was not verified (inert, pixel: nothing changed); likely a missed click',
      ],
    ];
    for (const [s, reason] of cases) {
      agent.durable('finding.suspect', { suspect: s });
      const f = await waitFinding(s.finding_id, 'rejected_at_gate', 'suspect', 'repro_queued');
      expect(f.status).toBe('rejected_at_gate');
      expect(f.gate?.passed).toBe(false);
      expect(f.gate?.reason).toContain(reason);
    }
    // A verified act passes; an unverified one fails even after a precise retry (SPEC §22).
    const dead = suspect(steps, {
      gate: {
        act: { step_id: last.id, verification: { outcome: 'inert', verified: false, method: 'pixel', retried: true, note: null } },
        symptom: base.gate!.symptom,
      },
    });
    agent.durable('finding.suspect', { suspect: dead });
    const deadF = await waitFinding(dead.finding_id, 'rejected_at_gate', 'repro_queued');
    expect(deadF.status).toBe('rejected_at_gate');
    expect(deadF.gate?.reason).toContain('after a retry');
    const ok = suspect(steps);
    agent.durable('finding.suspect', { suspect: ok });
    expect((await waitFinding(ok.finding_id, 'rejected_at_gate', 'repro_queued')).status).toBe('repro_queued');

    const list = await api('GET', '/api/v1/projects/prj_taskboard/findings?status=rejected_at_gate');
    expect(list.body.items).toHaveLength(5);
    const override = await api('POST', `/api/v1/findings/${cases[0]![0].finding_id}/actions`, { action: 'retry_repro', note: null });
    expect(override.body.status).toBe('repro_queued');
    expect(override.body.repro_path.length).toBeGreaterThan(0);
  });
});
