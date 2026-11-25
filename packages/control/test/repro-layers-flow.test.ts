// Repro cause analysis end to end (docs/findings.md#shortest-repro-path): a confirmed finding, a scripted fake
// agent over the real protocol, one test per layer and per escalation rule.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AgentSession,
  ControlMessage,
  Finding,
  FindingStatus,
  ImageRef,
  ReproAnalysis,
  ReproCandidate,
  ScreenObservation,
  Step,
  SuspectReport,
} from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedFixturesDir } from '../src/fixtures.js';
import { seedFixtures } from '../src/seed.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { GitHubMock } from './helpers/github-mock.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Assign = Extract<ControlMessage, { type: 'job.assign' }>;
type Outcome = 'reproduced' | 'not_reproduced' | 'path_failed' | 'error';
let srv: Srv;
let agent: FakeAgent;
let gh: GitHubMock;

const SESSION = 'ses_layers01';
const blob = (sha: string) => readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));

beforeEach(async () => {
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  gh = new GitHubMock();
  srv = await serverControl({ githubFetch: gh.fetch });
  // The fixture map (screens and transitions, same screen ids as the recorded steps): layer 1 routes over it.
  // Only the derived map: its rows point at fixture observations that aren't loaded, so FKs are off for the seed.
  const b = fixtures();
  srv.control.db.pragma('foreign_keys = OFF');
  await seedFixtures(srv.control, {
    ...b,
    agents: [],
    runs: [],
    jobs: [],
    sessions: [],
    steps: [],
    observations: [],
    screen_members: [],
    flows: [],
    corrections: [],
    uncertain_pairs: [],
    findings: [],
    claims: [],
    usage_records: [],
    account_limits: [],
  });
  srv.control.db.pragma('foreign_keys = ON');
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

/** Resolves when `pred` holds for the finding (event-driven, no polling). */
function waitFor(id: string, pred: (f: Finding) => boolean): Promise<Finding> {
  const ctl = srv.control;
  return new Promise((resolve) => {
    const check = () => {
      try {
        const f = ctl.findings.get(id);
        if (pred(f)) {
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
const waitStatus = (id: string, ...s: FindingStatus[]) => waitFor(id, (f) => s.includes(f.status));
const waitDone = (id: string) => waitFor(id, (f) => f.repro_analysis?.status === 'done');

/** Discovery job with the first `n` recorded steps of a fixture session. */
async function exploreSteps(n = 10): Promise<Step[]> {
  const run = await api('POST', '/api/v1/projects/prj_taskboard/runs', {
    fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
  });
  agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
  await agent.connect();
  const assign = (await agent.waitFor((m) => m.type === 'job.assign', { includePast: true })) as Assign;
  agent.received = agent.received.filter((m) => m !== assign);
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
    .slice(0, n)
    .map((s) => ({ ...s, job_id: job.id, run_id: run.body.id, session_id: SESSION }));
  let last = 0;
  for (const s of steps) {
    const obs: ScreenObservation[] = b.observations.filter((o) => o.step_id === s.id).map((o) => ({ ...o, session_id: SESSION }));
    for (const sha of new Set([...obs.map((o) => o.image.sha256), s.screenshot_after.sha256])) await agent.putBlob(sha, blob(sha));
    for (const o of obs) agent.durable('observation', { observation: o });
    last = agent.durable('step', { step: s });
  }
  await agent.acked(last);
  await agent.acked(agent.durable('job.status', { job_id: job.id, status: 'completed', detail: 'done' }));
  return steps;
}

function suspect(steps: Step[]): SuspectReport {
  const last = steps.at(-1)!;
  const image: ImageRef = {
    ...last.screenshot_after,
    crop_of: { sha256: last.screenshot_after.sha256, rect: { left: 10, top: 10, width: 200, height: 80 } },
  };
  return {
    finding_id: 'fnd_layers0001',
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
  };
}

/** The next repro job assignment (confirmation, layer replay or analysis). */
async function nextRepro(): Promise<Assign['payload']> {
  const a = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
  agent.received = agent.received.filter((m) => m !== a);
  agent.durable('job.accepted', { job_id: a.payload.job.id });
  agent.durable('job.status', { job_id: a.payload.job.id, status: 'running', detail: null });
  return a.payload;
}

/** Play a replay job: one attempt per outcome, then complete. */
async function playReplay(outcomes: Outcome[]): Promise<Assign['payload']> {
  const p = await nextRepro();
  expect(p.repro).not.toBeNull();
  const image = p.repro!.path.findLast((s) => s.expected_after)!.expected_after!;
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
        failed_at_step: outcome === 'path_failed' ? 1 : null,
        vision_check:
          outcome === 'path_failed' || outcome === 'error'
            ? null
            : { question: p.repro!.symptom_check, answer: outcome === 'reproduced' ? 'yes' : 'no', explanation: 'checked', image },
      },
    });
  });
  await agent.acked(agent.durable('job.status', { job_id: p.job.id, status: 'completed', detail: 'done' }));
  return p;
}

/** Answer an analysis job with candidates (or end it without an answer: `null`). */
async function playAnalysis(candidates: ReproCandidate[] | null, error: string | null = null): Promise<Assign['payload']> {
  const p = await nextRepro();
  expect(p.repro).toBeNull();
  expect(p.repro_analysis).toBeTruthy();
  const req = p.repro_analysis!;
  if (candidates !== null)
    agent.durable('repro.analysis', { finding_id: req.finding_id, job_id: p.job.id, layer: req.layer, candidates, error });
  await agent.acked(
    agent.durable('job.status', {
      job_id: p.job.id,
      status: candidates === null ? 'failed' : 'completed',
      detail: candidates === null ? 'no analysis support' : 'done',
    }),
  );
  return p;
}

/** A finding confirmed 3/3 on the first `n` steps; the analysis starts right after. */
async function confirmed(n = 10): Promise<{ f: Finding; steps: Step[] }> {
  const steps = await exploreSteps(n);
  const s = suspect(steps);
  agent.durable('finding.suspect', { suspect: s });
  await playReplay(['reproduced', 'reproduced', 'reproduced']);
  const f = await waitStatus(s.finding_id, 'confirmed');
  return { f, steps };
}

const replayable = (steps: Step[]) =>
  steps.filter((s) => ['act', 'route_to', 'scroll'].includes(s.tool) && (s.substeps.length > 0 || s.tool === 'scroll'));

describe('repro cause analysis', () => {
  it('layer 1: the direct path reproduces 3/3 → direct, verified, shorter', async () => {
    const { f, steps } = await confirmed();
    // Confirmation is not delayed: the finding is confirmed with the analysis running.
    expect(f.repro_analysis).toMatchObject({ status: 'running', stage: 'direct', layer: null });
    const p = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(p.repro).toMatchObject({ purpose: 'shorten', attempts: 3 });
    expect(p.repro!.hypothesis_id).toMatch(/^hyp_/);
    const path = p.repro!.path;
    expect(path.at(-1)).toMatchObject({ trigger: true, role: 'trigger', source_step_id: replayable(steps).at(-1)!.id });
    expect(path.filter((s) => s.role === 'cause' || s.role === 'step')).toEqual([]);

    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'direct', verified: true, flaky: false, cause: null, note: null });
    expect(a.short_path.length).toBeLessThan(a.full_path.length);
    expect(a.short_path.at(-1)!.relevance).toBe('verified');
    expect(a.full_path.map((s) => s.source_step_id)).toEqual(replayable(steps).map((s) => s.id));
    expect(a.full_path.at(-1)!.relevance).toBe('verified');
    expect(a.metrics).toEqual({ replays: 3, analyses: 0, steps_before: a.full_path.length, steps_after: a.short_path.length });
    expect(a.hypotheses).toHaveLength(1);
    expect(a.hypotheses[0]).toMatchObject({ layer: 'direct', status: 'reproduced', attempts: 3, reproduced: 3, job_id: p.job.id });

    // The shorten attempts are kept apart: the finding's repro attempts are the confirmation round only.
    const after = srv.control.findings.get(f.id);
    expect(after.repro_attempts).toHaveLength(3);
    expect(after.status).toBe('confirmed');
    expect(after.history.map((h) => h.to)).toEqual(['suspect', 'repro_queued', 'repro_running', 'reproduced', 'confirmed']);
  });

  it('a filed finding: a verified shorter path rewrites the same issue, keeping the note and the labels people added', async () => {
    const { f } = await confirmed();
    // Filed while the analysis runs: the issue shows the recorded path for now.
    const filed = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'file_issue', note: 'Also seen on the tablet layout.' });
    expect(filed.status).toBe(200);
    const issue = gh.issues[0]!;
    expect(issue.body).not.toContain('<b>Full path (');
    expect(issue.labels.some((l) => l.startsWith('rover:repro-'))).toBe(false);
    issue.labels.push('team:web');
    const recordedSteps = issue.body.split('### Steps to reproduce\n')[1]!.split('\n\n')[0]!.split('\n').length;

    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const done = await waitFor(
      f.id,
      (x) => x.repro_analysis?.status === 'done' && x.issue?.evidence_commit_sha !== filed.body.issue.evidence_commit_sha,
    );
    const a = done.repro_analysis!;
    expect(done.status).toBe('filed');
    expect(done.issue!.number).toBe(issue.number);
    // Same issue, new body in the same format: the short path, the layer line, the full path collapsed.
    expect(gh.issues).toHaveLength(1);
    const steps = issue.body.split('### Steps to reproduce\n')[1]!.split('\n\n')[0]!.split('\n');
    expect(steps).toHaveLength(a.short_path.length);
    expect(steps.length).toBeLessThanOrEqual(recordedSteps);
    expect(issue.body).toContain(
      `_Shortest path, reproduced on every replay (Direct): ${a.short_path.length} steps instead of ${a.full_path.length}._`,
    );
    expect(issue.body).toContain(
      `<summary><b>Full path (${a.full_path.length} steps)</b>: everything Rover did up to the trigger</summary>`,
    );
    expect(issue.body).toContain('> Also seen on the tablet layout.');
    expect(issue.body).toContain(`rover-evidence@${done.issue!.evidence_commit_sha.slice(0, 12)}`);
    expect(issue.labels).toEqual(expect.arrayContaining(['rover', 'team:web', 'rover:repro-direct']));
    expect(gh.labels.has('rover:repro-direct')).toBe(true);
    expect(gh.comments).toEqual([{ issue: issue.number, body: expect.stringMatching(/^Rover found a shorter path/) }]);
  });

  it('partial (1/3): keeps the path, marks it flaky, does not escalate', async () => {
    const { f } = await confirmed();
    await playReplay(['reproduced', 'not_reproduced', 'not_reproduced']);
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'direct', verified: false, flaky: true });
    expect(a.note).toBe('1/3 attempts reproduced: the path is kept and marked flaky');
    expect(a.short_path.at(-1)!.relevance).toBe('likely');
    expect(a.hypotheses.map((h) => h.status)).toEqual(['partial']);
    // No analysis job was queued.
    expect(agent.received.some((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro')).toBe(false);
  });

  it('errors say nothing: 2/2 finished attempts are not a full round, so it is partial', async () => {
    const { f } = await confirmed();
    await playReplay(['reproduced', 'error', 'reproduced']);
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'direct', flaky: true, verified: false });
    expect(a.hypotheses[0]).toMatchObject({ attempts: 2, reproduced: 2, status: 'partial' });
  });

  it('layer 2: 0/3 direct escalates; the brain picks causes; the cause path reproduces → recorded', async () => {
    const { f, steps } = await confirmed();
    await playReplay(['not_reproduced', 'not_reproduced', 'path_failed']);
    const rp = replayable(steps);
    const cause = rp[Math.floor(rp.length / 2)]!;
    const p = await playAnalysis([
      {
        summary: 'The counter keeps a task deleted while a search is active',
        causes: [{ step_id: cause.id, reason: 'deletes a task' }],
        setup: [],
      },
      { summary: 'second pick', causes: [{ step_id: rp[1]!.id, reason: 'opens the list' }], setup: [] },
      { summary: 'over the cap', causes: [{ step_id: rp[2]!.id, reason: 'x' }], setup: [] },
    ]);
    // The request carries every recorded step with what was recorded about it.
    const req = p.repro_analysis!;
    expect(req).toMatchObject({ layer: 'recorded', max: 2, tried: [] });
    expect(req.steps.map((s) => s.step_id)).toEqual(steps.map((s) => s.id));
    expect(req.steps.at(-1)!.trigger).toBe(true);
    expect(req.steps.filter((s) => s.trigger)).toHaveLength(1);
    expect(req.steps.some((s) => s.after !== null)).toBe(true);
    expect(req.steps[1]!.gap_ms).not.toBeNull();
    expect(req.environment.viewport).toEqual({ width: 1280, height: 720 });

    const replay = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const path = replay.repro!.path;
    expect(path.filter((s) => s.role === 'cause')).toEqual([
      expect.objectContaining({ source_step_id: cause.id, reason: 'deletes a task', relevance: 'likely' }),
    ]);
    expect(path.at(-1)!.trigger).toBe(true);

    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'recorded', verified: true, cause: 'The counter keeps a task deleted while a search is active' });
    expect(a.hypotheses.map((h) => [h.layer, h.rank, h.status])).toEqual([
      ['direct', 1, 'not_reproduced'],
      ['recorded', 1, 'reproduced'],
      ['recorded', 2, 'skipped'],
    ]);
    expect(a.note).toMatch(/1 more candidates ignored \(cap 2\)/);
    expect(a.metrics).toMatchObject({ replays: 6, analyses: 1 });
    // The cause is marked on the full path too.
    expect(a.full_path.find((s) => s.source_step_id === cause.id)).toMatchObject({ relevance: 'verified', reason: 'deletes a task' });
    expect(a.short_path.find((s) => s.role === 'cause')!.relevance).toBe('verified');
  });

  it('layer 3: recorded fails, the brain gets what was tried and a setup wait reproduces → inferred', async () => {
    const { f, steps } = await confirmed();
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const rp = replayable(steps);
    await playAnalysis([{ summary: 'deleting a task', causes: [{ step_id: rp[3]!.id, reason: 'deletes' }], setup: [] }]);
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const p = await playAnalysis([
      {
        summary: '60 s wait before the click',
        causes: [],
        setup: [{ before_step_id: null, action: { kind: 'wait', instruction: 'Wait 60 seconds', wait_ms: 60_000, scroll: null } }],
      },
    ]);
    expect(p.repro_analysis).toMatchObject({ layer: 'inferred', max: 5 });
    expect(p.repro_analysis!.tried.map((t) => [t.layer, t.status, t.attempts])).toEqual([
      ['direct', 'not_reproduced', 3],
      ['recorded', 'not_reproduced', 3],
    ]);
    const replay = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const path = replay.repro!.path;
    expect(path.at(-2)).toMatchObject({ role: 'setup', setup: { kind: 'wait', wait_ms: 60_000 }, instruction: 'Wait 60 seconds' });
    expect(path.at(-1)!.trigger).toBe(true);

    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'inferred', verified: true, cause: 'needed: 60 s wait before the click' });
    expect(a.metrics).toMatchObject({ replays: 9, analyses: 2 });
    expect(a.short_path.find((s) => s.role === 'setup')!.relevance).toBe('verified');
  });

  it('nothing reproduces → unexplained: the full path stands, the best recorded pick marked likely', async () => {
    const { f, steps } = await confirmed();
    srv.control.settings.update({
      findings: {
        ...srv.control.settings.get().findings,
        repro_layers: { ...srv.control.settings.get().findings.repro_layers, max_hypotheses: 1 },
      },
    });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const rp = replayable(steps);
    await playAnalysis([{ summary: 'deleting a task', causes: [{ step_id: rp[3]!.id, reason: 'deletes' }], setup: [] }]);
    await playReplay(['path_failed', 'path_failed', 'path_failed']);
    // The hypothesis cap is a count, not a time: only the first of two hypotheses is tested.
    await playAnalysis([
      {
        summary: 'reload first',
        causes: [],
        setup: [{ before_step_id: null, action: { kind: 'reload', instruction: 'Reload the page', wait_ms: null, scroll: null } }],
      },
      {
        summary: 'never tested',
        causes: [],
        setup: [{ before_step_id: null, action: { kind: 'reload', instruction: 'Reload', wait_ms: null, scroll: null } }],
      },
    ]);
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'unexplained', verified: false, flaky: false, cause: null });
    expect(a.short_path).toEqual(a.full_path);
    expect(a.note).toMatch(/^nothing shorter reproduced/);
    expect(a.hypotheses.map((h) => [h.layer, h.status])).toEqual([
      ['direct', 'not_reproduced'],
      ['recorded', 'path_failed'],
      ['inferred', 'not_reproduced'],
    ]);
    expect(a.full_path.find((s) => s.source_step_id === rp[3]!.id)).toMatchObject({ relevance: 'likely', reason: 'deletes' });
    expect(a.metrics.steps_after).toBe(a.metrics.steps_before);
  });

  it('an analysis job that ends without an answer (older agent) escalates; layer 3 off → unexplained', async () => {
    const { f } = await confirmed();
    srv.control.settings.update({
      findings: {
        ...srv.control.settings.get().findings,
        repro_layers: { ...srv.control.settings.get().findings.repro_layers, inferred: false },
      },
    });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis(null);
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a.layer).toBe('unexplained');
    expect(a.note).toMatch(/recorded: the analysis job failed without an answer/);
  });

  it('an agent that rejects the analysis job (no repro plan) fails it instead of requeueing it', async () => {
    const { f } = await confirmed();
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const a1 = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
    agent.received = agent.received.filter((m) => m !== a1);
    await agent.acked(agent.durable('job.rejected', { job_id: a1.payload.job.id, reason: 'repro job without a repro plan' }));
    expect(srv.control.store.job(a1.payload.job.id)).toMatchObject({
      status: 'failed',
      outcome_summary: 'rejected: repro job without a repro plan',
    });
    // Layer 3 is asked next (its job is rejected the same way), then the full path stands.
    const a2 = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
    agent.received = agent.received.filter((m) => m !== a2);
    expect(a2.payload.repro_analysis!.layer).toBe('inferred');
    await agent.acked(agent.durable('job.rejected', { job_id: a2.payload.job.id, reason: 'repro job without a repro plan' }));
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a.layer).toBe('unexplained');
    expect(a.note).toMatch(/inferred: the analysis job failed without an answer \(rejected: repro job without a repro plan\)/);
  });

  it('a brain error escalates like no answer', async () => {
    const { f } = await confirmed();
    srv.control.settings.update({
      findings: {
        ...srv.control.settings.get().findings,
        repro_layers: { ...srv.control.settings.get().findings.repro_layers, inferred: false },
      },
    });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis([], 'the brain answered no JSON');
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'unexplained', metrics: expect.objectContaining({ analyses: 1 }) });
    expect(a.note).toMatch(/recorded: the brain answered no JSON/);
  });

  it('turned off: no analysis; analyze_repro is a 409 then, and on unconfirmed findings', async () => {
    srv.control.settings.update({
      findings: {
        ...srv.control.settings.get().findings,
        repro_layers: { ...srv.control.settings.get().findings.repro_layers, enabled: false },
      },
    });
    const { f } = await confirmed();
    expect(f.repro_analysis ?? null).toBeNull();
    const off = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'analyze_repro', note: null });
    expect(off.status).toBe(409);
  });

  it('backfill: a finding confirmed before the upgrade is analysed in the background with the same replay jobs', async () => {
    // "Before the upgrade": the finding is confirmed while the analysis is off, so it has none.
    const layers = srv.control.settings.get().findings.repro_layers;
    const set = (enabled: boolean) =>
      srv.control.settings.update({ findings: { ...srv.control.settings.get().findings, repro_layers: { ...layers, enabled } } });
    set(false);
    const { f } = await confirmed();
    expect(f.repro_analysis ?? null).toBeNull();
    const off = await api('POST', '/api/v1/projects/prj_taskboard/findings/analyze-repro');
    expect(off.status).toBe(409);

    set(true);
    const started = await api('POST', '/api/v1/projects/prj_taskboard/findings/analyze-repro');
    expect(started).toEqual({ status: 200, body: { project_id: 'prj_taskboard', started: [f.id], skipped: 0 } });
    const p = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(p.repro).toMatchObject({ purpose: 'shorten', attempts: 3 });
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'direct', verified: true });
    // The confirmation history is untouched; a second backfill finds nothing left to do.
    expect(srv.control.findings.get(f.id).repro_attempts).toHaveLength(3);
    const again = await api('POST', '/api/v1/projects/prj_taskboard/findings/analyze-repro');
    expect(again.body).toEqual({ project_id: 'prj_taskboard', started: [], skipped: 1 });
  });

  it('analyze_repro re-runs a done analysis and ignores the superseded job; repro-log exports it; run metrics count it', async () => {
    const { f } = await confirmed();
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const first = (await waitDone(f.id)).repro_analysis!;
    const again = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'analyze_repro', note: null });
    expect(again.status).toBe(200);
    expect((again.body as Finding).repro_analysis).toMatchObject({ status: 'running', stage: 'direct' });
    // Re-run while that replay is running: its late end changes nothing.
    const running = await nextRepro();
    const rerun = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'analyze_repro', note: null });
    expect(rerun.status).toBe(200);
    await agent.acked(agent.durable('job.status', { job_id: running.job.id, status: 'completed', detail: 'late' }));
    expect(srv.control.findings.get(f.id).repro_analysis).toMatchObject({
      status: 'running',
      hypotheses: [expect.objectContaining({ status: 'running' })],
    });
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a.layer).toBe('direct');
    expect(a.started_at >= first.started_at).toBe(true);
    expect(a.hypotheses).toHaveLength(1);

    const log = await api('GET', '/api/v1/projects/prj_taskboard/findings/repro-log');
    expect(log.status).toBe(200);
    const entry = log.body.findings.find((e: { finding_id: string }) => e.finding_id === f.id);
    expect(entry).toMatchObject({ layer: 'direct', verified: true, hypotheses: [expect.objectContaining({ status: 'reproduced' })] });

    const run = srv.control.store.job(srv.control.store.session(SESSION).job_id).run_id!;
    const m = srv.control.runMetrics.snapshot(run, false);
    expect(m.repro_layers).toMatchObject({ analysed: 1, direct: 1, pending: 0 });
    expect(m.repro_layers.findings).toEqual([
      {
        finding_id: f.id,
        layer: 'direct',
        replays: a.metrics.replays,
        steps_before: a.metrics.steps_before,
        steps_after: a.metrics.steps_after,
      },
    ]);
  });

  it('a duplicate candidate path is skipped, not replayed twice', async () => {
    const { f } = await confirmed();
    srv.control.settings.update({
      findings: {
        ...srv.control.settings.get().findings,
        repro_layers: { ...srv.control.settings.get().findings.repro_layers, inferred: false },
      },
    });
    const direct = await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    // A "cause" that is the trigger itself yields the direct path again.
    const trigger = direct.repro!.path.at(-1)!.source_step_id!;
    await playAnalysis([{ summary: 'just the trigger', causes: [{ step_id: trigger, reason: 'the click' }], setup: [] }]);
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a.layer).toBe('unexplained');
    expect(a.hypotheses[1]).toMatchObject({ layer: 'recorded', status: 'skipped' });
    expect(a.hypotheses[1]!.note).toMatch(/^same path as hyp_/);
    expect(a.metrics.replays).toBe(3);
  });
});

// The stored analysis parses as the contract says (guards the JSON column).
export type { ReproAnalysis };
