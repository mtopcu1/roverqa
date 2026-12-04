// A report gives exactly one lead and nothing else (W02). What the agent says it saw travels as a `report` record on
// its stream and becomes one lead: of the engine on an engine run, of the built-in checker on a built-in run. Nothing
// else comes of it: no finding stored off a lead, no repro attempt, no repro layer job, no repro job with a finding
// id. The frames of the path of before (`finding.suspect`, `repro.result`, `repro.analysis`, `repro.progress`, the
// `finding.dedupe_hint` call) are gone from the protocol, and no source file names them.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_MESSAGE_TYPES, type AgentSession, JobAssignment, RPC_METHODS, type Step } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { inputId, lead, streamOf } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };

type Srv = Awaited<ReturnType<typeof serverControl>>;
let srv: Srv | null = null;
const agents: FakeAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await srv?.cleanup();
  srv = null;
});

/** A running control with one run of the project and an agent that holds its job: an engine run, or a built-in one. */
async function running(engine: FakeRecordEngine | null) {
  const s = await serverControl(
    engine
      ? {
          config: recordEngineConfig(engine),
          env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
          fetch: (url: string | URL | Request, init?: RequestInit) => engine.fetch(String(url), init ?? {}),
        }
      : {},
  );
  srv = s;
  appPerAgent(s.control);
  const res = await fetch(`${s.url}/api/v1/projects/${PROJECT}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${s.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(FLEET),
  });
  expect(res.status).toBe(201);
  const run = (await res.json()) as { id: string; checker: string };
  const agent = new FakeAgent({ url: s.url, token: s.agentToken });
  agents.push(agent);
  await agent.connect();
  const assign = await agent.waitFor((m) => m.type === 'job.assign', { includePast: true });
  if (assign.type !== 'job.assign') throw new Error('no job');
  const jobId = assign.payload.job.id;
  agent.durable('job.accepted', { job_id: jobId });
  const sent = s.control.sentLeads;
  if (!sent) throw new Error('control wired no leads as sent');
  return { s, ctl: s.control, run, agent, jobId, sent };
}

type Ctx = Awaited<ReturnType<typeof running>>;

/** The agent sends one record of its stream and waits for control's ack. */
async function record(c: Ctx, rec: unknown): Promise<void> {
  const seq = c.agent.nextSeq++;
  c.agent.outbox.push({ seq, type: 'stream.record' as never, payload: { job_id: c.jobId, record: rec } });
  c.agent.sendRaw('stream.record', { job_id: c.jobId, record: rec }, seq);
  await c.agent.acked(seq);
}

/** The agent's report, as its reporter sends it: an input it was made at, then the report record. */
async function report(c: Ctx) {
  const stream = streamOf();
  const input = stream.input(0);
  await record(c, input);
  const rep = stream.report(inputId(input));
  await record(c, rep);
  return { input, report: rep };
}

const count = (c: Ctx, sql: string) => (c.ctl.db.prepare(sql).get() as { n: number }).n;

/** Everything a report must not leave behind: a finding off a lead, a repro attempt, a layer job, a repro job of a finding. */
function nothingElse(c: Ctx): void {
  expect(count(c, 'SELECT COUNT(*) AS n FROM findings f WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.finding_id = f.id)')).toBe(0);
  expect(count(c, 'SELECT COUNT(*) AS n FROM repro_attempts')).toBe(0);
  expect(count(c, 'SELECT COUNT(*) AS n FROM repro_layer_jobs')).toBe(0);
  expect(count(c, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'repro' AND finding_id IS NOT NULL")).toBe(0);
}

/** The frame an agent of before sent beside the record, with the report's words. */
function suspectFrameOfBefore(c: Ctx, sessionId: string, stepId: string): unknown {
  return {
    suspect: {
      finding_id: 'fnd_ofbefore0001',
      project_id: PROJECT,
      job_id: c.jobId,
      session_id: sessionId,
      step_id: stepId,
      screen_id: null,
      title: 'The label is cut off',
      severity: 'S3',
      expected: 'the label fits',
      actual: 'the label is cut off',
      reported_steps: 'open the settings',
      symptom_check: 'Is the label cut off?',
      evidence: [{ kind: 'step', step_id: stepId, caption: 'the step it was seen at' }],
      reported_at: new Date().toISOString(),
      gate: null,
    },
  };
}

describe('a report gives exactly one lead and nothing else', () => {
  it('on a built-in run: the report record is one claim lead of the built-in checker', async () => {
    const c = await running(null);
    expect(c.run.checker).toBe('builtin');
    const { report: rep } = await report(c);
    await c.sent.sync();
    const leads = c.ctl.db.prepare('SELECT lead_id, checker, run_id, job_id FROM leads').all() as { lead_id: string; checker: string }[];
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ checker: 'builtin', run_id: c.run.id, job_id: c.jobId });
    if (rep.type !== 'report') throw new Error('not a report');
    // The lead is the report's: its id is made of the report's.
    expect(leads[0]?.lead_id).toContain(rep.report.id.replace(/^rpt_/, ''));
    nothingElse(c);
    // Another pass makes nothing more of the same report.
    await c.sent.sync();
    expect(count(c, 'SELECT COUNT(*) AS n FROM leads')).toBe(1);
    nothingElse(c);
  });

  it('on an engine run: the report is handed to the engine once, and the lead the engine answers is the one lead', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    expect(c.run.checker).toBe('engine');
    const { input, report: rep } = await report(c);
    await c.ctl.recordForwarder.flush();
    if (rep.type !== 'report') throw new Error('not a report');
    const reports = engine.records.filter((r) => r.record.type === 'report');
    expect(reports).toHaveLength(1);
    expect(reports[0]?.record).toMatchObject({ type: 'report', report: { id: rep.report.id } });
    const id = inputId(input);
    const held = { type: 'held', reason: 'confidence under the limit of the expectation' };
    engine.leads.set(PROJECT, [lead({ id: 'lead:report', key: 'k:report', gate: held, trigger: { input_id: id, seen_at_input_id: id, setup: [] } })]);
    await c.sent.sync();
    const leads = c.ctl.db.prepare('SELECT lead_id, checker, run_id, job_id FROM leads').all();
    expect(leads).toEqual([{ lead_id: 'lead:report', checker: 'engine', run_id: c.run.id, job_id: c.jobId }]);
    nothingElse(c);
  });

  it('an agent of before that still sends the suspect frame: control acks and drops it, and nothing comes of it', async () => {
    const c = await running(null);
    // A session and a step of the job, as the agent of before had them when it reported.
    const b = fixtures();
    const session: AgentSession = {
      ...b.sessions.find((x) => x.id === 'ses_run1a1')!,
      id: 'ses_ofbefore0001',
      job_id: c.jobId,
      agent_id: c.agent.agentId!,
      ended_at: null,
      end_reason: null,
    };
    c.agent.durable('session.started', { session });
    const first = b.steps.filter((x) => x.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq)[0]!;
    const step: Step = { ...first, job_id: c.jobId, run_id: c.run.id, session_id: session.id };
    await c.agent.acked(c.agent.durable('step', { step }));
    const seq = c.agent.nextSeq++;
    c.agent.sendRaw('finding.suspect', suspectFrameOfBefore(c, session.id, step.id), seq);
    await Promise.race([c.agent.acked(seq), c.agent.waitClose()]);
    expect(count(c, 'SELECT COUNT(*) AS n FROM findings')).toBe(0);
    nothingElse(c);
    expect(c.agent.connected).toBe(true);
  });
});

describe('the protocol has one path for a report', () => {
  const REMOVED_FRAMES = ['finding.suspect', 'repro.result', 'repro.analysis', 'repro.progress'];

  it('knows no suspect frame, no repro frame and no duplicate hint call', () => {
    for (const type of REMOVED_FRAMES) expect(AGENT_MESSAGE_TYPES, type).not.toContain(type);
    expect(Object.keys(RPC_METHODS)).not.toContain('finding.dedupe_hint');
    expect(Object.keys(JobAssignment.shape)).not.toContain('repro');
    expect(Object.keys(JobAssignment.shape)).not.toContain('repro_analysis');
  });

  it('no source file names the removed frames', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const names = [...REMOVED_FRAMES, 'finding.dedupe_hint'];
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        const p = join(dir, entry);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry)) {
          const text = readFileSync(p, 'utf8');
          for (const name of names) if (text.includes(name)) offenders.push(`${p.slice(root.length)}: ${name}`);
        }
      }
    };
    for (const pkg of readdirSync(join(root, 'packages'))) walk(join(root, 'packages', pkg, 'src'));
    expect(offenders).toEqual([]);
  });
});
