// Slow response and no reaction through the findings flow: the gate, the repro plan's response check, the 2-of-3
// confirmation and the filed issue (labels, measured times). Helpers as in findings-flow.test.ts.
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

const SESSION = 'ses_timeflow1';
const blob = (sha: string) => readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));

beforeEach(async () => {
  vi.stubEnv('GITHUB_TOKEN', 'test-token');
  gh = new GitHubMock();
  srv = await serverControl({ githubFetch: gh.fetch });
  // The measured times of the full recorded path; the layers have their own suite.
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
async function exploreSteps(): Promise<{ jobId: string; steps: Step[] }> {
  const run = await api('POST', '/api/v1/projects/prj_taskboard/runs', {
    fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }],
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
    finding_id: `fnd_time${String(++fn).padStart(4, '0')}`,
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

/** Play a measured repro job: one attempt per measured time (null = no change within the grace period). */
async function playTimed(measured: (number | null)[], reproduces: (ms: number | null) => boolean): Promise<Assign['payload']> {
  const a = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
  agent.received = agent.received.filter((m) => m !== a);
  const p = a.payload;
  agent.durable('job.accepted', { job_id: p.job.id });
  agent.durable('job.status', { job_id: p.job.id, status: 'running', detail: null });
  measured.forEach((ms, index) => {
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
        outcome: reproduces(ms) ? 'reproduced' : 'not_reproduced',
        failed_at_step: null,
        vision_check: null,
        response: { response_ms: ms, grace_ms: 3000, check_ms: 250 },
      },
    });
  });
  await finishJob(p.job.id);
  return p;
}

const slow = (ms: number | null) => ms === null || ms >= 1000;
const silent = (ms: number | null) => ms === null;

function timed(steps: Step[], kind: 'slow_response' | 'no_reaction'): SuspectReport {
  const s = suspect(steps);
  const last = steps.at(-1)!;
  const reaction = kind === 'slow_response' ? 'within_grace' : 'none';
  const response = {
    reaction,
    response_ms: kind === 'slow_response' ? 1800 : null,
    grace_used: true,
    grace_ms: 3000,
    check_ms: 250,
    slow_response_ms: 1000,
  } as const;
  return {
    ...s,
    kind,
    severity: kind === 'slow_response' ? 'S4' : 'S3',
    title: kind === 'slow_response' ? 'Slow response: "Open details" took 1.8 s on Tasks' : '"Open details" does nothing',
    actual:
      kind === 'slow_response' ? 'The screen changed 1800 ms after the click.' : 'Nothing changed for 3 s, also not after a second click.',
    timing: { element: 'Open details', screen_name: 'Tasks', discovery: response },
    gate: {
      act: {
        step_id: last.id,
        verification:
          kind === 'slow_response'
            ? { outcome: 'local', verified: true, method: 'pixel', retried: false, note: null, response }
            : { outcome: 'inert', verified: false, method: 'pixel', retried: true, note: 'nothing changed', response },
      },
      symptom: s.gate!.symptom,
    },
  };
}

describe('slow response and no reaction', () => {
  it.each([
    ['slow_response', [1500, 1200, null], 'confirmed', 'the full recorded path: 3/3 attempts reproduced'],
    // A replay that reacted in time counts against it as much as a slow one counts for it: flaky, not confirmed.
    [
      'slow_response',
      [1500, 400, null],
      'flaky',
      'the full recorded path: 2/3 attempts reproduced (not every attempt that reached the trigger showed it)',
    ],
    ['slow_response', [1800, 300, 600], 'flaky', 'the full recorded path: 1/3 attempts reproduced (fewer than needed)'],
    ['no_reaction', [null, null, null], 'confirmed', 'the full recorded path: 3/3 attempts reproduced'],
    [
      'no_reaction',
      [null, null, 2000],
      'flaky',
      'the full recorded path: 2/3 attempts reproduced (not every attempt that reached the trigger showed it)',
    ],
    ['no_reaction', [null, 700, 2000], 'flaky', 'the full recorded path: 1/3 attempts reproduced (fewer than needed)'],
  ] as const)('%s measured %j → %s', async (kind, measured, status, note) => {
    const rule = kind === 'slow_response' ? slow : silent;
    // The policy would confirm on one replay; timing kinds need two.
    srv.control.settings.update({ findings: { ...srv.control.settings.get().findings, repro_confirm_min: 1 } });
    const { jobId, steps } = await exploreSteps();
    const s = timed(steps, kind);
    agent.durable('finding.suspect', { suspect: s });
    const queued = await waitFinding(s.finding_id, 'repro_queued', 'rejected_at_gate');
    expect(queued.status).toBe('repro_queued');
    expect(queued.kind).toBe(kind);
    await finishJob(jobId);
    const plan = await playTimed([...measured], rule);
    expect(plan.repro!.response_check).toEqual({ kind, grace_ms: 3000, check_ms: 250, slow_response_ms: 1000, max_host_load: 1 });
    const f = await waitFinding(s.finding_id, 'confirmed', 'flaky', 'not_reproduced');
    expect(f.status).toBe(status);
    expect(f.history.find((h) => ['reproduced', 'flaky'].includes(h.to))!.note).toBe(note);
    expect(f.repro_attempts.map((a) => a.response?.response_ms)).toEqual([...measured]);
    expect(f.timing?.discovery.reaction).toBe(kind === 'slow_response' ? 'within_grace' : 'none');
  });

  it('files with the kind label (created when missing) and the measured times', async () => {
    const { jobId, steps } = await exploreSteps();
    const s = timed(steps, 'slow_response');
    agent.durable('finding.suspect', { suspect: s });
    await waitFinding(s.finding_id, 'repro_queued');
    await finishJob(jobId);
    await playTimed([1500, 1700, 1600], slow);
    await waitFinding(s.finding_id, 'confirmed');
    const filed = await api('POST', `/api/v1/findings/${s.finding_id}/actions`, { action: 'file_issue', note: null });
    expect(filed.body.status).toBe('filed');
    expect(gh.issues[0]!.labels).toEqual(expect.arrayContaining(['rover', 'severity:S4', 'rover:performance']));
    expect([...gh.labels]).toContain('rover:performance');
    const body = gh.issues[0]!.body;
    expect(body).toContain('### Response time');
    expect(body).toContain('| Discovery | first change after 1800 ms |');
    expect(body).toContain('| Replay 2 | first change after 1700 ms (reproduced) |');
    expect(body).toContain('Grace period 3000 ms, checked every 250 ms; slow from 1000 ms');
  });

  it('two slow controls on one screen are two findings; the same control again is a duplicate', async () => {
    const { jobId, steps } = await exploreSteps();
    const a = timed(steps, 'slow_response');
    agent.durable('finding.suspect', { suspect: a });
    await waitFinding(a.finding_id, 'repro_queued');
    await finishJob(jobId);
    await playTimed([1500, 1700, 1600], slow);
    await waitFinding(a.finding_id, 'confirmed');
    const b = { ...timed(steps, 'slow_response'), title: 'Slow response: "Export" took 1.8 s on Tasks' };
    b.timing = { ...b.timing!, element: 'Export' };
    agent.durable('finding.suspect', { suspect: b });
    expect((await waitFinding(b.finding_id, 'repro_queued', 'duplicate')).status).toBe('repro_queued');
    const again = { ...timed(steps, 'slow_response'), actual: 'The screen changed 2400 ms after the click.' };
    agent.durable('finding.suspect', { suspect: again });
    const dup = await waitFinding(again.finding_id, 'duplicate', 'repro_queued');
    expect(dup.dedupe_key).toBe(srv.control.findings.get(a.finding_id).dedupe_key);
    expect(dup.dedupe_key).not.toBe(srv.control.findings.get(b.finding_id).dedupe_key);
    expect(dup.status).toBe('duplicate');
    expect(dup.duplicate_of).toBe(a.finding_id);
  });
});
