// Dedupe over the real protocol: reports of one bug that reach control out of order still end up as one finding.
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

const SESSION = 'ses_dedupe0001';
const blob = (sha: string) => readFileSync(join(sharedFixturesDir(), 'blobs', `${sha}.png`));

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

  it('an earlier report that reproduces after a later one was confirmed is its duplicate, not a second finding', async () => {
    const steps = await exploreSteps();
    // B reported now; A (same bug, same step) reported a minute earlier but delivered later (agent buffered frames).
    const B = suspect(steps, 'fnd_dedupelate1');
    const A = suspect(steps, 'fnd_dedupeearl1', new Date(Date.now() - 60_000).toISOString());
    agent.durable('finding.suspect', { suspect: B });
    await waitStatus(B.finding_id, 'repro_queued');
    agent.durable('finding.suspect', { suspect: A });
    // A is not clustered onto B at triage (B is "later"), so it is verified on its own.
    await waitStatus(A.finding_id, 'repro_queued', 'duplicate');

    const pb = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(pb.repro!.finding_id).toBe(B.finding_id);
    await waitStatus(B.finding_id, 'confirmed', 'filed');
    const pa = await playReplay(['reproduced', 'reproduced', 'reproduced']);
    expect(pa.repro!.finding_id).toBe(A.finding_id);
    const a = await waitStatus(A.finding_id, 'confirmed', 'filed', 'duplicate');
    // Same screen, same trigger step, identical symptom text: one bug, so one of the two must be a duplicate.
    expect(a.status).toBe('duplicate');
  });
});
