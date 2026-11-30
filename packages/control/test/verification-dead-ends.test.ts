// Verification dead-ends over the real protocol: a verification that is started must end, and one a user ends must stop.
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
import { seedFixtures } from '../src/seed.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { GitHubMock } from './helpers/github-mock.js';

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Assign = Extract<ControlMessage, { type: 'job.assign' }>;
type Outcome = 'reproduced' | 'not_reproduced' | 'error' | 'inconclusive';

const SESSION = 'ses_deadend01';
const blob = (sha: string) => readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));
/** Time for late results to be handled. Only a wrong "no job queued" pass can come from it, never a spurious failure. */
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

describe('verification over the real protocol', () => {
  let srv: Srv;
  let agent: FakeAgent;
  let gh: GitHubMock;

  beforeEach(async () => {
    vi.stubEnv('GITHUB_TOKEN', 'test-token');
    gh = new GitHubMock();
    srv = await serverControl({ githubFetch: gh.fetch });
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
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    return { status: res.status, body: (await res.json()) as any };
  };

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

  function suspect(steps: Step[], findingId: string, reportedAt = new Date().toISOString()): SuspectReport {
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
      reported_at: reportedAt,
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

  async function nextRepro(): Promise<Assign['payload']> {
    const a = (await agent.waitFor((m) => m.type === 'job.assign' && m.payload.job.kind === 'repro', { includePast: true })) as Assign;
    agent.received = agent.received.filter((m) => m !== a);
    agent.durable('job.accepted', { job_id: a.payload.job.id });
    agent.durable('job.status', { job_id: a.payload.job.id, status: 'running', detail: null });
    return a.payload;
  }

  async function playReplay(outcomes: Outcome[]): Promise<Assign['payload']> {
    const p = await nextRepro();
    const image = p.repro!.path.findLast((s) => s.expected_after)?.expected_after ?? p.repro!.path.at(-1)!.expected_after!;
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
          ...(outcome === 'inconclusive' ? { reason: 'wrong screen' } : {}),
          failed_at_step: null,
          vision_check:
            outcome === 'error' || outcome === 'inconclusive'
              ? null
              : { question: p.repro!.symptom_check, answer: outcome === 'reproduced' ? 'yes' : 'no', explanation: 'checked', image },
        },
      });
    });
    await agent.acked(agent.durable('job.status', { job_id: p.job.id, status: 'completed', detail: 'done' }));
    return p;
  }

  it('"Retry repro" on a gate-rejected finding of a project created after control started concludes', async () => {
    // serverControl() puts the project AFTER Control (and so FindingsPipeline) was constructed: exactly like a project
    // created from the dashboard on a running control. Its first finding fails the gate and the user overrides it.
    const steps = await exploreSteps();
    const s = { ...suspect(steps, 'fnd_deadgate01'), gate: undefined };
    agent.durable('finding.suspect', { suspect: s });
    expect((await waitStatus(s.finding_id, 'rejected_at_gate')).status).toBe('rejected_at_gate');

    const override = await api('POST', `/api/v1/findings/${s.finding_id}/actions`, { action: 'retry_repro', note: null });
    expect(override.body.status).toBe('repro_queued');
    // Layer 1 reproduces 3/3: the finding must be confirmed.
    await playReplay(['reproduced', 'reproduced', 'reproduced']);
    // Waits for the verdict itself (no fixed sleep): a finding that never concludes fails on the test timeout.
    const f = await waitStatus(s.finding_id, 'confirmed', 'flaky', 'not_reproduced', 'inconclusive');
    expect(f.status).toBe('confirmed');
  });

  it('rejecting a finding while its verification runs stops it: no further layer is queued', async () => {
    const steps = await exploreSteps();
    const s = suspect(steps, 'fnd_deadreject1');
    agent.durable('finding.suspect', { suspect: s });
    await waitFor(s.finding_id, (x) => x.status === 'repro_queued' && x.repro_analysis?.status === 'running');
    const rej = await api('POST', `/api/v1/findings/${s.finding_id}/actions`, { action: 'reject', note: 'false positive' });
    expect(rej.body.status).toBe('rejected');
    // The layer-1 job was already handed to the agent; it finishes without reproducing.
    await playReplay(['not_reproduced', 'not_reproduced', 'not_reproduced']);
    await settle();
    // Nothing more may be queued for a rejected finding (here: a layer-2 brain analysis job is queued).
    const open = srv.control.db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro' AND finding_id = ? AND status IN ('queued', 'assigned')")
      .get(s.finding_id);
    expect(open).toEqual({ n: 0 });
    const f = srv.control.findings.get(s.finding_id);
    expect(f.status).toBe('rejected');
    expect(f.repro_analysis?.status).toBe('done');
    expect(f.repro_analysis?.note).toMatch(/verification stopped/);
  });
});
