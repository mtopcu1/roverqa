// Verification end to end (docs/reference/findings.md): the layers ARE the repro. A suspect goes to layer 1, 2, 3,
// then the full recorded path, over the real protocol with a scripted fake agent; one test per layer and rule.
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
  ReproResponse,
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
type Outcome = 'reproduced' | 'not_reproduced' | 'path_failed' | 'error' | 'inconclusive';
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

/**
 * What "done" means, the same for every ending of an analysis: it has ended, nothing is left to try, the step count is
 * the short path's, and "unexplained" always means the full recorded path.
 */
function expectClosed(a: ReproAnalysis): void {
  expect(a.ended_at).not.toBeNull();
  expect(a.hypotheses.filter((h) => h.status === 'pending' || h.status === 'running')).toEqual([]);
  expect(a.metrics.steps_after).toBe(a.short_path.length);
  if (a.layer === 'unexplained') expect(a.short_path).toEqual(a.full_path);
}

/** Resolves when `pred` holds for the finding (event-driven, no polling); a done analysis is checked by `expectClosed`. */
function waitFor(id: string, pred: (f: Finding) => boolean): Promise<Finding> {
  return waitForRaw(id, pred).then((f) => {
    if (f.repro_analysis?.status === 'done') expectClosed(f.repro_analysis);
    return f;
  });
}

function waitForRaw(id: string, pred: (f: Finding) => boolean): Promise<Finding> {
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
async function exploreSteps(n = 10, tail: (steps: Step[]) => Step[] = (x) => x): Promise<Step[]> {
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
  steps.push(...tail(steps).slice(steps.length));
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

function suspect(steps: Step[], findingId = 'fnd_layers0001'): SuspectReport {
  const last = steps.at(-1)!;
  const image: ImageRef = {
    ...last.screenshot_after,
    crop_of: { sha256: last.screenshot_after.sha256, rect: { left: 10, top: 10, width: 200, height: 80 } },
  };
  return {
    finding_id: findingId,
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

/** Play a replay job: one attempt per outcome, then complete. Inconclusive attempts carry `reason`. */
async function playReplay(
  outcomes: Outcome[],
  reason: string | null = null,
  responses: (ReproResponse | null)[] = [],
): Promise<Assign['payload']> {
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
        ...(outcome === 'inconclusive' ? { reason } : {}),
        ...(responses[index] ? { response: responses[index] } : {}),
        failed_at_step: outcome === 'path_failed' ? 1 : null,
        vision_check:
          outcome === 'path_failed' || outcome === 'error' || outcome === 'inconclusive'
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

/** A suspect on the first `n` steps: its verification starts with layer 1, no full-path round first. */
async function verifying(
  n = 10,
  tail?: (steps: Step[]) => Step[],
  edit: (s: SuspectReport) => SuspectReport = (s) => s,
): Promise<{ f: Finding; steps: Step[] }> {
  const steps = await exploreSteps(n, tail);
  const s = edit(suspect(steps));
  // A scroll has no act verification: the agent's gate sends no act for it.
  if (steps.at(-1)!.tool === 'scroll') s.gate = { ...s.gate!, act: null };
  agent.durable('finding.suspect', { suspect: s });
  const f = await waitFor(s.finding_id, (x) => x.status === 'repro_queued' && x.repro_analysis?.status === 'running');
  return { f, steps };
}
/** The verification's end: the finding leaves repro_queued / repro_running. */
const waitVerdict = (id: string) => waitStatus(id, 'confirmed', 'flaky', 'not_reproduced', 'inconclusive', 'filed');

/** A finding verified 3/3 by layer 1 (for the re-run of a done analysis). */
async function confirmed(n = 10): Promise<{ f: Finding; steps: Step[] }> {
  const { f, steps } = await verifying(n);
  await playReplay(['reproduced', 'reproduced', 'reproduced']);
  return { f: await waitStatus(f.id, 'confirmed'), steps };
}

const replayable = (steps: Step[]) =>
  steps.filter((s) => ['act', 'route_to', 'scroll'].includes(s.tool) && (s.substeps.length > 0 || s.tool === 'scroll'));

describe('verification: the layers are the repro', () => {
  const layers = (over: Partial<ReturnType<typeof policyLayers>>) =>
    srv.control.settings.update({
      findings: { ...srv.control.settings.get().findings, repro_layers: { ...policyLayers(), ...over } },
    });
  const policyLayers = () => srv.control.settings.get().findings.repro_layers;

  it('layer 1: the direct path reproduces 3/3 → confirmed by Direct, no full-path round first', async () => {
    const { f, steps } = await verifying();
    // The first repro job is layer 1: no confirmation replay of the full path before it.
    expect(f.repro_analysis).toMatchObject({ status: 'running', stage: 'direct', layer: null });
    const p = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(p.repro).toMatchObject({ purpose: 'shorten', attempts: 3 });
    expect(p.repro!.hypothesis_id).toMatch(/^hyp_/);
    const path = p.repro!.path;
    expect(path.at(-1)).toMatchObject({ trigger: true, role: 'trigger', source_step_id: replayable(steps).at(-1)!.id });
    // The trigger carries the screen it must start on (checked before it runs).
    expect(path.at(-1)!.from_screen?.screen_id).toBe(steps.at(-2)!.screen_at_capture.screen_id);
    expect(path.filter((s) => s.role === 'cause' || s.role === 'step')).toEqual([]);
    // The sign-in that runs again after every reset.
    expect(p.repro!.setup?.every((s) => s.role === 'preamble')).toBe(true);

    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    // Status changes only: a confirmed finding that isn't auto-filed also gets a note row saying why.
    expect(done.history.filter((h) => h.from !== h.to).map((h) => h.to)).toEqual([
      'suspect',
      'repro_queued',
      'repro_running',
      'reproduced',
      'confirmed',
    ]);
    expect(done.history.find((h) => h.to === 'reproduced')!.note).toBe('layer 1 (direct): 3/3 attempts reproduced');
    // The layer's attempts are the finding's repro attempts.
    expect(done.repro_attempts).toHaveLength(3);
    const a = done.repro_analysis!;
    expect(a).toMatchObject({ status: 'done', layer: 'direct', verified: true, flaky: false, cause: null, note: null });
    expect(a.short_path.length).toBeLessThan(a.full_path.length);
    expect(a.full_path.map((s) => s.source_step_id)).toEqual(replayable(steps).map((s) => s.id));
    expect(a.metrics).toEqual({ replays: 3, analyses: 0, steps_before: a.full_path.length, steps_after: a.short_path.length });
    expect(a.hypotheses).toEqual([
      expect.objectContaining({ layer: 'direct', status: 'reproduced', attempts: 3, reproduced: 3, job_id: p.job.id }),
    ]);
    // Exactly one repro job ran.
    expect(srv.control.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get()).toEqual({ n: 1 });
  });

  it('errors say nothing: 2/2 finished attempts reproduce → confirmed', async () => {
    const { f } = await verifying();
    await playReplay(['reproduced', 'error', 'reproduced']);
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    expect(done.repro_analysis!.hypotheses[0]).toMatchObject({ attempts: 2, reproduced: 2, status: 'reproduced' });
  });

  it('seen twice over two paths and never missed is reproduced, as two clear attempts over two paths are not reproduced', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    await playReplay(['reproduced', 'inconclusive', 'inconclusive']);
    await playAnalysis([]);
    await playReplay(['reproduced', 'inconclusive', 'inconclusive']);
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    expect(done.history.map((h) => h.note)).toContain(
      '2 attempts reproduced over several paths; none that reached the trigger was without the symptom',
    );
    // No single path confirmed it: the path is not marked verified.
    expect(done.repro_analysis).toMatchObject({ verified: false, flaky: true });
  });

  it('partial (1/3) is not a confirmation: the layers go on; nothing better → flaky with the partial path', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    await playReplay(['reproduced', 'not_reproduced', 'not_reproduced']);
    // The brain has no recorded cause and layer 3 is off: the full recorded path is the last safety net.
    await playAnalysis([]);
    const full = await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    expect(full.repro).toMatchObject({ purpose: 'confirm', hypothesis_id: null });
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('flaky');
    expect(done.history.find((h) => h.to === 'flaky')!.note).toBe('layer 1 (direct): 1/3 attempts reproduced (fewer than needed)');
    const a = done.repro_analysis!;
    expect(a).toMatchObject({ layer: 'direct', verified: false, flaky: true });
    expect(a.hypotheses.map((h) => h.status)).toEqual(['partial']);
  });

  it('layer 2: 0/3 direct asks the brain; the cause path reproduces → confirmed by Recorded', async () => {
    const { f, steps } = await verifying();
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
    const req = p.repro_analysis!;
    expect(req).toMatchObject({ layer: 'recorded', max: 2, tried: [] });
    expect(req.steps.map((s) => s.step_id)).toEqual(steps.map((s) => s.id));
    expect(req.steps.filter((s) => s.trigger)).toHaveLength(1);
    expect(req.environment.viewport).toEqual({ width: 1280, height: 720 });

    const replay = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(replay.repro!.path.filter((s) => s.role === 'cause')).toEqual([
      expect.objectContaining({ source_step_id: cause.id, reason: 'deletes a task', relevance: 'likely' }),
    ]);
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    const a = done.repro_analysis!;
    expect(a).toMatchObject({ layer: 'recorded', verified: true, cause: 'The counter keeps a task deleted while a search is active' });
    expect(a.hypotheses.map((h) => [h.layer, h.rank, h.status])).toEqual([
      ['direct', 1, 'not_reproduced'],
      ['recorded', 1, 'reproduced'],
      ['recorded', 2, 'skipped'],
    ]);
    expect(a.note).toMatch(/1 more candidates ignored \(cap 2\)/);
    expect(a.metrics).toMatchObject({ replays: 6, analyses: 1 });
    expect(a.full_path.find((s) => s.source_step_id === cause.id)).toMatchObject({ relevance: 'verified', reason: 'deletes a task' });
  });

  it('an analysis answer naming another finding is ignored even if it gets past the socket scope check', async () => {
    const { f } = await verifying();
    await playReplay(['not_reproduced', 'not_reproduced', 'path_failed']);
    const p = await nextRepro();
    expect(p.repro_analysis).toMatchObject({ finding_id: f.id, layer: 'recorded' });
    // Straight to the flow (the socket's scope check refuses this earlier): the right job, another finding's id.
    const flow = srv.control.findings.flow;
    // The other finding doesn't exist (applying its verdict throws); what matters is that this one is untouched.
    await Promise.resolve(
      flow.onReproAnalysis?.({
        finding_id: 'fnd_another0001',
        job_id: p.job.id,
        layer: 'recorded',
        candidates: [],
        error: 'forged answer',
      }),
    ).catch(() => {});
    const after = srv.control.findings.get(f.id).repro_analysis!;
    expect(after.metrics.analyses).toBe(0);
    expect(after.note ?? '').not.toContain('forged answer');
    expect(flow.isLayerJob?.(p.job.id)).toBe(true);
    // The job's own answer still counts.
    agent.durable('repro.analysis', { finding_id: f.id, job_id: p.job.id, layer: 'recorded', candidates: [], error: 'no idea' });
    await agent.acked(agent.durable('job.status', { job_id: p.job.id, status: 'completed', detail: 'done' }));
    const answered = await waitFor(f.id, (x) => (x.repro_analysis?.metrics.analyses ?? 0) > 0);
    expect(answered.repro_analysis!.note).toContain('no idea');
  });

  it('regression: a scroll that only reveals an older bug is the trigger; layer 2 adds the filter back → confirmed', async () => {
    // The gate's walk-back made "scroll down" the trigger (the bug was below the fold); the filter that caused it is an
    // earlier step. Layer 1 (scroll alone on a fresh app) can't show it; layer 2 replays the filter, then the scroll.
    const scrollAfter = (steps: Step[]): Step[] => {
      const prev = steps.at(-1)!;
      const scroll: Step = {
        ...prev,
        id: 'stp_scrollrev01',
        seq: prev.seq + 1,
        tool: 'scroll',
        instruction: 'scroll down page',
        substeps: [],
        screenshot_before: prev.screenshot_after,
        result: { status: 'ok', summary: null, error: null },
      };
      return [...steps, scroll];
    };
    const { f, steps } = await verifying(12, scrollAfter);
    const trigger = steps.at(-1)!;
    expect(trigger.tool).toBe('scroll');
    const direct = await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    expect(direct.repro!.path.find((s) => s.trigger)).toMatchObject({ source_step_id: trigger.id });
    const filter = steps.findLast((s) => /filter the task list/.test(s.instruction ?? ''))!;
    await playAnalysis([
      { summary: 'The filter makes the range wrong', causes: [{ step_id: filter.id, reason: 'filters the list' }], setup: [] },
    ]);
    const replay = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(replay.repro!.path.filter((s) => s.role === 'cause').map((s) => s.source_step_id)).toEqual([filter.id]);
    expect(replay.repro!.path.find((s) => s.trigger)).toMatchObject({ source_step_id: trigger.id });
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    expect(done.repro_analysis).toMatchObject({ layer: 'recorded', verified: true });
  });

  it('layer 3: recorded fails, the brain gets what was tried and a setup wait reproduces → Inferred', async () => {
    const { f, steps } = await verifying();
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const rp = replayable(steps);
    await playAnalysis([{ summary: 'deleting a task', causes: [{ step_id: rp[3]!.id, reason: 'deletes' }], setup: [] }]);
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const p = await playAnalysis([
      {
        summary: '2 s wait before the click',
        causes: [],
        setup: [{ before_step_id: null, action: { kind: 'wait', instruction: 'Wait 2 seconds', wait_ms: 2_000, scroll: null } }],
      },
    ]);
    expect(p.repro_analysis).toMatchObject({ layer: 'inferred', max: 3 });
    expect(p.repro_analysis!.tried.map((t) => [t.layer, t.status, t.attempts])).toEqual([
      ['direct', 'not_reproduced', 3],
      ['recorded', 'not_reproduced', 3],
    ]);
    const replay = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(replay.repro!.path.at(-2)).toMatchObject({ role: 'setup', setup: { kind: 'wait', wait_ms: 2_000 } });
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    expect(done.repro_analysis).toMatchObject({ layer: 'inferred', verified: true, cause: 'needed: 2 s wait before the click' });
    expect(done.repro_analysis!.metrics).toMatchObject({ replays: 9, analyses: 2 });
  });

  it('no layer confirms: the full recorded path 3/3 is the last safety net → confirmed, unexplained, best pick likely', async () => {
    const { f, steps } = await verifying();
    layers({ max_hypotheses: 1 });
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
    const full = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(full.repro).toMatchObject({ purpose: 'confirm', hypothesis_id: null });
    expect(full.repro!.path.map((s) => s.source_step_id)).toEqual(rp.map((s) => s.id));

    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    expect(done.history.find((h) => h.to === 'reproduced')!.note).toBe('the full recorded path: 3/3 attempts reproduced');
    const a = done.repro_analysis!;
    expect(a).toMatchObject({ layer: 'unexplained', verified: true, cause: null });
    expect(a.short_path).toEqual(a.full_path);
    expect(a.hypotheses.map((h) => [h.layer, h.status])).toEqual([
      ['direct', 'not_reproduced'],
      // A path that broke every time never reached the trigger: inconclusive, not "not reproduced".
      ['recorded', 'inconclusive'],
      ['inferred', 'not_reproduced'],
    ]);
    expect(a.full_path.find((s) => s.source_step_id === rp[3]!.id)).toMatchObject({ relevance: 'likely', reason: 'deletes' });
  });

  it('a wait hypothesis may use the time that really passed in discovery, never more', async () => {
    // The discovery session idled 90 s before the trigger (the brain thought, the tab stayed open).
    const { f } = await verifying(10, (steps) => {
      const t = replayable(steps).at(-1)!;
      const later = (ts: string | null) => (ts ? new Date(Date.parse(ts) + 90_000).toISOString() : ts);
      for (const s of steps.slice(steps.indexOf(t))) Object.assign(s, { started_at: later(s.started_at), ended_at: later(s.ended_at) });
      return steps;
    });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis([]);
    const wait = (s: number) => ({
      summary: `idle ${s} s before the click`,
      causes: [],
      setup: [{ before_step_id: null, action: { kind: 'wait' as const, instruction: `Wait ${s} s`, wait_ms: s * 1000, scroll: null } }],
    });
    await playAnalysis([wait(120), wait(60)]);
    const hyps = srv.control.findings.get(f.id).repro_analysis!.hypotheses.filter((h) => h.layer === 'inferred');
    expect(hyps.map((h) => h.status)).toEqual(['skipped', 'running']);
    expect(hyps[0]!.note).toBe('a wait of 120 s is longer than the 92.4 s that passed there in the discovery session');
  });

  it('a non-reproducing timing finding stops after the cap: 3 hypotheses at most, no invented idle minutes', async () => {
    const noReaction = (x: SuspectReport): SuspectReport => ({
      ...x,
      kind: 'no_reaction',
      timing: {
        element: 'click "Archive"',
        screen_name: 'Tasks',
        discovery: { reaction: 'none', response_ms: null, grace_used: true, grace_ms: 3000, check_ms: 250, slow_response_ms: 1000 },
      },
      gate: {
        ...x.gate!,
        act: {
          step_id: x.step_id,
          verification: { outcome: 'inert', verified: false, method: 'pixel', retried: true, note: 'nothing changed', response: null },
        },
      },
    });
    const { f, steps } = await verifying(10, undefined, (x) => {
      const t = noReaction(x);
      t.gate!.act!.verification.response = t.timing!.discovery;
      return t;
    });
    const rp = replayable(steps);
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis([{ summary: 'deleting a task', causes: [{ step_id: rp[3]!.id, reason: 'deletes' }], setup: [] }]);
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const wait = (s: number) => ({
      summary: `idle ${s} s before the click`,
      causes: [],
      setup: [{ before_step_id: null, action: { kind: 'wait' as const, instruction: `Wait ${s} s`, wait_ms: s * 1000, scroll: null } }],
    });
    const reload = {
      summary: 'reload first',
      causes: [],
      setup: [{ before_step_id: null, action: { kind: 'reload' as const, instruction: 'Reload', wait_ms: null, scroll: null } }],
    };
    // Five hypotheses, two of them idle times longer than the 2.4 s that passed before the trigger in discovery.
    await playAnalysis([wait(60), wait(300), reload, wait(5), wait(2)]);
    const hyps = srv.control.findings.get(f.id).repro_analysis!.hypotheses.filter((h) => h.layer === 'inferred');
    expect(hyps.map((h) => [h.summary, h.status])).toEqual([
      ['idle 60 s before the click', 'skipped'],
      ['idle 300 s before the click', 'skipped'],
      ['reload first', 'running'],
    ]);
    expect(hyps[1]!.note).toBe('a wait of 300 s is longer than the 2.4 s that passed there in the discovery session');
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    // Then the full recorded path, and the verdict: nothing past the cap.
    const full = await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    expect(full.repro!.hypothesis_id).toBeNull();
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('not_reproduced');
    // Visible, not silent: "Cause not found", and the finding can be retried.
    expect(done.repro_analysis).toMatchObject({ status: 'done', layer: 'unexplained' });
    expect(done.repro_analysis!.note).toMatch(
      /^cause not found: the 3 hypotheses the cap allows were tried\..*2 more candidates ignored \(cap 3\)/,
    );
    expect(done.history.at(-1)!.note).toContain('cause not found (hypothesis cap 3 reached)');
    expect(srv.control.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get()).toEqual({ n: 6 });
    expect((await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'retry_repro', note: null })).status).toBe(200);
  });

  it('every layer and the full path reach the trigger without the symptom → not reproduced', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis([]);
    await playReplay(['not_reproduced', 'not_reproduced', 'path_failed']);
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('not_reproduced');
    expect(done.history.at(-1)!.note).toBe('5 attempts reached the trigger; none showed the symptom');
    expect(done.inconclusive_reason ?? null).toBeNull();
  });

  it('nothing reached the trigger → inconclusive with the most common reason, and retryable', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    await playReplay(['inconclusive', 'inconclusive', 'path_failed'], 'route ended on the wrong screen');
    await playAnalysis([]);
    await playReplay(['inconclusive', 'inconclusive', 'inconclusive'], 'route ended on the wrong screen');
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('inconclusive');
    expect(done.inconclusive_reason).toBe('route ended on the wrong screen');
    expect(done.repro_analysis!.hypotheses[0]).toMatchObject({ layer: 'direct', status: 'inconclusive' });
    // Inconclusive is not "not reproduced": the user can verify it again.
    const retry = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'retry_repro', note: null });
    expect(retry.status).toBe(200);
    const again = await waitFor(f.id, (x) => x.status === 'repro_queued' || x.status === 'repro_running');
    expect(again.inconclusive_reason ?? null).toBeNull();
  });

  it('lost jobs are inconclusive, never "not reproduced"', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    // The layer-1 replay, the brain's analysis and the full-path replay are all lost.
    for (let i = 0; i < 3; i++) {
      const p = await nextRepro();
      await agent.acked(agent.durable('job.status', { job_id: p.job.id, status: 'failed', detail: 'browser crashed' }));
    }
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('inconclusive');
    expect(done.inconclusive_reason).toBe('no attempt finished (the repro jobs were lost)');
  });

  it('an analysis job that ends without an answer escalates; layer 3 off → the full path', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis(null);
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const a = (await waitVerdict(f.id)).repro_analysis!;
    expect(a.layer).toBe('unexplained');
    expect(a.note).toMatch(/recorded: the analysis job failed without an answer/);
  });

  it('an agent that rejects the analysis job (no repro plan) fails it instead of requeueing it', async () => {
    const { f } = await verifying();
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    for (const layer of ['recorded', 'inferred']) {
      const a = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
      agent.received = agent.received.filter((m) => m !== a);
      expect(a.payload.repro_analysis!.layer).toBe(layer);
      await agent.acked(agent.durable('job.rejected', { job_id: a.payload.job.id, reason: 'repro job without a repro plan' }));
      expect(srv.control.store.job(a.payload.job.id)).toMatchObject({
        status: 'failed',
        outcome_summary: 'rejected: repro job without a repro plan',
      });
    }
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const a = (await waitVerdict(f.id)).repro_analysis!;
    expect(a.layer).toBe('unexplained');
    expect(a.note).toMatch(/inferred: the analysis job failed without an answer \(rejected: repro job without a repro plan\)/);
  });

  it('a brain error escalates like no answer', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await playAnalysis([], 'the brain answered no JSON');
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const a = (await waitVerdict(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'unexplained', metrics: expect.objectContaining({ analyses: 1 }) });
    expect(a.note).toMatch(/recorded: the brain answered no JSON/);
  });

  it('a duplicate candidate path is skipped, not replayed twice', async () => {
    const { f } = await verifying();
    layers({ inferred: false });
    const direct = await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const trigger = direct.repro!.path.at(-1)!.source_step_id!;
    await playAnalysis([{ summary: 'just the trigger', causes: [{ step_id: trigger, reason: 'the click' }], setup: [] }]);
    // Straight to the full path: the recorded pick was the direct path again.
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    const a = (await waitVerdict(f.id)).repro_analysis!;
    expect(a.hypotheses[1]).toMatchObject({ layer: 'recorded', status: 'skipped' });
    expect(a.hypotheses[1]!.note).toMatch(/^same path as hyp_/);
  });

  it('turned off: only the full recorded path is replayed; analyze_repro is a 409', async () => {
    layers({ enabled: false });
    const { f } = await verifying();
    expect(f.repro_analysis).toMatchObject({ stage: 'full', hypotheses: [] });
    const p = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(p.repro).toMatchObject({ purpose: 'confirm', hypothesis_id: null });
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    const off = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'analyze_repro', note: null });
    expect(off.status).toBe(409);
  });
});

describe('second click: decided by the agent with proof of the target; a conflict on one replay stops the escalation', () => {
  /** The planted bug: the first click on "Mark as done" is ignored for the grace period, a second click works. */
  const secondClick = (s: SuspectReport): SuspectReport => ({
    ...s,
    title: 'First click on "Mark as done" does nothing; a second click is needed',
    actual: 'Nothing changed for 3 s after the first click; the task only became Done after a second click.',
    symptom_check: 'Did the task only become Done after a second click on "Mark as done"?',
    timing: {
      element: 'click "Mark as done"',
      screen_name: 'Task detail',
      discovery: { reaction: 'second_click', response_ms: null, grace_used: true, grace_ms: 3000, check_ms: 250, slow_response_ms: 1000 },
    },
  });
  const proof = { screen: true, located: true };
  const r = (response_ms: number | null, second_click_ms?: number | null, more: Partial<ReproResponse> = {}): ReproResponse => ({
    response_ms,
    ...(second_click_ms === undefined ? {} : { second_click_ms }),
    grace_ms: 3000,
    check_ms: 250,
    proof,
    host_load: 0.3,
    ...more,
  });
  const repros = () => (srv.control.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get() as { n: number }).n;

  it('regression: first click ignored, second works → confirmed at layer 1 in 3 replays', async () => {
    const { f } = await verifying(10, undefined, secondClick);
    expect(f.kind ?? null).toBeNull();
    const p = await playReplay(['reproduced', 'reproduced', 'reproduced'], null, [r(null, 0), r(null, 0), r(null, 0)]);
    expect(p.repro!.response_check).toEqual({
      kind: 'first_click',
      grace_ms: 3000,
      check_ms: 250,
      slow_response_ms: 1000,
      max_host_load: 1,
    });
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('confirmed');
    expect(done.history.find((h) => h.to === 'reproduced')!.note).toBe('layer 1 (direct): 3/3 attempts reproduced');
    expect(done.repro_analysis!.metrics.replays).toBe(3);
    expect(repros()).toBe(1);
  });

  it('A: "no change" without proof of the target (the acceptance run: no second click, vision said no) never confirms', async () => {
    const { f } = await verifying(10, undefined, secondClick);
    const old = { proof: undefined, host_load: undefined };
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced'], null, [
      r(null, undefined, old),
      r(null, undefined, old),
      r(null, undefined, old),
    ]);
    // Not confirmed by the measurement: the layers go on.
    expect((await nextRepro()).repro_analysis?.layer).toBe('recorded');
    expect(srv.control.findings.get(f.id).status).not.toBe('confirmed');
    expect(srv.control.findings.get(f.id).repro_analysis!.hypotheses[0]).toMatchObject({ status: 'not_reproduced' });
  });

  it('C: a replay where the element simply reacted is plain not_reproduced; escalation continues', async () => {
    const { f } = await verifying(10, undefined, secondClick);
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced'], null, [r(250), r(250), r(250)]);
    expect((await nextRepro()).repro_analysis?.layer).toBe('recorded');
    expect(srv.control.findings.get(f.id).repro_analysis!.hypotheses[0]).toMatchObject({ layer: 'direct', status: 'not_reproduced' });
  });

  it('C: measurement and vision disagree on the same replay → inconclusive with the reason, no more hypotheses', async () => {
    const { f } = await verifying(10, undefined, secondClick);
    const conflict = 'the second click changed the screen, but not into the expected result';
    await playReplay(['inconclusive', 'not_reproduced', 'not_reproduced'], conflict, [r(null, 0, { conflict }), r(250), r(250)]);
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('inconclusive');
    expect(done.history.at(-1)!.note).toContain(
      'layer 1 (direct): the measured response and the vision check of the same replay disagreed in 1 replay',
    );
    expect(done.repro_analysis!.hypotheses).toEqual([expect.objectContaining({ layer: 'direct', status: 'inconclusive' })]);
    expect(repros()).toBe(1);
  });

  it('E: replays measured on a busy host are not counted: inconclusive "host busy", not escalated', async () => {
    const { f } = await verifying(10, undefined, secondClick);
    const busy = 'host busy (load 2.50 per CPU); measured times not counted';
    await playReplay(['reproduced', 'inconclusive', 'inconclusive'], busy, [
      r(null, 0),
      r(null, 0, { host_load: 2.5 }),
      r(null, 0, { host_load: 2.5 }),
    ]);
    const done = await waitVerdict(f.id);
    expect(done.status).toBe('inconclusive');
    expect(done.history.at(-1)!.note).toMatch(/layer 1 \(direct\): host busy: 2 replays measured under high load not counted; retry later/);
    expect(repros()).toBe(1);
  });

  it('one replay of three is not enough for a second-click suspect, even with repro_confirm_min 1', async () => {
    srv.control.settings.update({ findings: { ...srv.control.settings.get().findings, repro_confirm_min: 1 } });
    const { f } = await verifying(10, undefined, secondClick);
    await playReplay(['reproduced', 'not_reproduced', 'not_reproduced'], null, [r(null, 0), r(250), r(250)]);
    // Partial: the layers go on (layer 2 asks the brain).
    const next = await nextRepro();
    expect(next.repro_analysis?.layer).toBe('recorded');
    expect(srv.control.findings.get(f.id).repro_analysis!.hypotheses[0]).toMatchObject({ status: 'partial', reproduced: 1 });
  });
});

describe('sighting clusters (deduped before any verification)', () => {
  it('a second sighting of an active finding joins its cluster without a job of its own', async () => {
    const { f, steps } = await verifying();
    const second = suspect(steps, 'fnd_layers0002');
    agent.durable('finding.suspect', { suspect: second });
    const dup = await waitStatus(second.finding_id, 'duplicate');
    expect(dup.duplicate_of).toBe(f.id);
    const head = srv.control.findings.get(f.id);
    expect(head.occurrences).toBe(2);
    expect((head.sightings ?? []).map((s) => [s.finding_id, s.rule])).toEqual([
      [f.id, 'first'],
      [second.finding_id, expect.any(String)],
    ]);
    // One verification for the cluster: still the one layer-1 job.
    expect(srv.control.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get()).toEqual({ n: 1 });
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect((await waitVerdict(f.id)).status).toBe('confirmed');
  });

  it('unmerge: a wrongly clustered finding leaves the cluster, is verified on its own and never clusters there again', async () => {
    const { f, steps } = await verifying();
    const second = suspect(steps, 'fnd_layers0004');
    agent.durable('finding.suspect', { suspect: second });
    await waitStatus(second.finding_id, 'duplicate');
    // Only a merged finding can be unmerged.
    expect((await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'unmerge', note: null })).status).toBe(409);
    const res = await api('POST', `/api/v1/findings/${second.finding_id}/actions`, { action: 'unmerge', note: null });
    expect(res.status).toBe(200);
    const own = srv.control.findings.get(second.finding_id);
    expect(own).toMatchObject({ status: 'repro_queued', duplicate_of: null, unmerged_from: [f.id] });
    expect(own.history.at(-1)).toMatchObject({ from: 'duplicate', to: 'repro_queued', actor: 'user' });
    const head = srv.control.findings.get(f.id);
    expect(head.occurrences).toBe(1);
    expect(head.sightings ?? []).toEqual([]);
    // Its own verification: a second layer-1 job.
    expect(srv.control.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro'").get()).toEqual({ n: 2 });
    // Dedupe never puts it back (also not after its own repro, when dedupe runs again).
    const d = srv.control.findingsFlow.dedupe;
    const get = (id: string) => srv.control.findings.get(id);
    expect(await d.find(own, 0.92, get, ['repro_queued', 'repro_running', 'reproduced', 'confirmed', 'filed'])).toBeNull();
  });

  it('a sighting of an inconclusive finding verifies the cluster again, from the new recording', async () => {
    const { f, steps } = await verifying();
    srv.control.settings.update({
      findings: {
        ...srv.control.settings.get().findings,
        repro_layers: { ...srv.control.settings.get().findings.repro_layers, inferred: false },
      },
    });
    await playReplay(['inconclusive', 'inconclusive', 'inconclusive'], "couldn't get past sign-in");
    await playAnalysis([]);
    await playReplay(['inconclusive', 'inconclusive', 'inconclusive'], "couldn't get past sign-in");
    expect((await waitVerdict(f.id)).status).toBe('inconclusive');
    const second = suspect(steps, 'fnd_layers0003');
    agent.durable('finding.suspect', { suspect: second });
    await waitStatus(second.finding_id, 'duplicate');
    const again = await waitFor(f.id, (x) => x.status === 'repro_queued' || x.status === 'repro_running');
    expect(again.path_source).toBe(second.finding_id);
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect((await waitVerdict(f.id)).status).toBe('confirmed');
  });
});

describe('cause analysis of confirmed findings (backfill and re-runs)', () => {
  /** Confirmed by the full path with the layers off (as before the upgrade), then the layers are turned on. */
  async function confirmedBeforeLayers(): Promise<Finding> {
    const set = (enabled: boolean) =>
      srv.control.settings.update({
        findings: {
          ...srv.control.settings.get().findings,
          repro_layers: { ...srv.control.settings.get().findings.repro_layers, enabled },
        },
      });
    set(false);
    const steps = await exploreSteps();
    const s = suspect(steps);
    agent.durable('finding.suspect', { suspect: s });
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const f = await waitStatus(s.finding_id, 'confirmed');
    // Before the upgrade there was no analysis at all.
    srv.control.db.prepare('UPDATE findings SET repro_analysis_json = NULL WHERE id = ?').run(f.id);
    set(true);
    return srv.control.findings.get(f.id);
  }

  it('backfill: a confirmed finding is analysed in the background; its confirmation attempts are untouched', async () => {
    const f = await confirmedBeforeLayers();
    expect(f.repro_analysis ?? null).toBeNull();
    const started = await api('POST', '/api/v1/projects/prj_taskboard/findings/analyze-repro');
    expect(started).toEqual({ status: 200, body: { project_id: 'prj_taskboard', started: [f.id], skipped: 0 } });
    const p = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(p.repro).toMatchObject({ purpose: 'shorten', attempts: 3 });
    const a = (await waitDone(f.id)).repro_analysis!;
    expect(a).toMatchObject({ layer: 'direct', verified: true });
    const after = srv.control.findings.get(f.id);
    expect(after.status).toBe('confirmed');
    expect(after.repro_attempts).toHaveLength(3);
    const again = await api('POST', '/api/v1/projects/prj_taskboard/findings/analyze-repro');
    expect(again.body).toEqual({ project_id: 'prj_taskboard', started: [], skipped: 1 });
  });

  it('a filed finding: a verified shorter path rewrites the same issue, keeping the note and the labels people added', async () => {
    const f = await confirmedBeforeLayers();
    const filed = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'file_issue', note: 'Also seen on the tablet layout.' });
    expect(filed.status).toBe(200);
    const issue = gh.issues[0]!;
    expect(issue.body).not.toContain('<b>Full path (');
    issue.labels.push('team:web');
    const recordedSteps = issue.body.split('### Steps to reproduce\n')[1]!.split('\n\n')[0]!.split('\n').length;

    expect((await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'analyze_repro', note: null })).status).toBe(200);
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    const done = await waitFor(
      f.id,
      (x) => x.repro_analysis?.status === 'done' && x.issue?.evidence_commit_sha !== filed.body.issue.evidence_commit_sha,
    );
    const a = done.repro_analysis!;
    expect(done.status).toBe('filed');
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
    expect(issue.labels).toEqual(expect.arrayContaining(['rover', 'team:web', 'rover:repro-direct']));
    expect(gh.comments).toEqual([{ issue: issue.number, body: expect.stringMatching(/^Rover found a shorter path/) }]);
  });

  it('analyze_repro re-runs a done analysis and ignores the superseded job; repro-log exports it; run metrics count it', async () => {
    const { f } = await confirmed();
    const first = srv.control.findings.get(f.id).repro_analysis!;
    const again = await api('POST', `/api/v1/findings/${f.id}/actions`, { action: 'analyze_repro', note: null });
    expect(again.status).toBe(200);
    expect((again.body as Finding).repro_analysis).toMatchObject({ status: 'running', stage: 'direct' });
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
    // The re-runs replace nothing of the verification: its 3 attempts stay the finding's.
    expect(srv.control.findings.get(f.id).repro_attempts).toHaveLength(3);

    const log = await api('GET', '/api/v1/projects/prj_taskboard/findings/repro-log');
    expect(log.status).toBe(200);
    const entry = log.body.findings.find((e: { finding_id: string }) => e.finding_id === f.id);
    expect(entry).toMatchObject({ layer: 'direct', verified: true });

    const run = srv.control.store.job(srv.control.store.session(SESSION).job_id).run_id!;
    const m = srv.control.runMetrics.snapshot(run, false);
    expect(m.repro_layers).toMatchObject({ analysed: 1, direct: 1, pending: 0 });
  });
});

// The stored analysis parses as the contract says (guards the JSON column).
export type { ReproAnalysis };
