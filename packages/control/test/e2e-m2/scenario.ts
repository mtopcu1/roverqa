// What the tests of this folder share: one control on a real socket, an agent that speaks the agent protocol to it,
// and on an engine run a recorded engine on contract version 2 behind control's HTTP calls.
//
// The seams, and nothing past them:
// - everything an agent would send goes in as frames over the WebSocket (FakeAgent). Nothing is written into
//   control's store in its place;
// - the engine is the recorded one (FakeRecordEngine). It does not think, so the two steps that stand for its work
//   (`engineRaises`, `engineJudges`) read only what control sent it over HTTP, and answer from that;
// - control's periodic work (forward records, read leads, move checks on, place jobs) is run now by `pass` instead of
//   waiting for its timers. It is the same work, in the same order.
//
// What a test may put in directly is configuration only: the app instances of the project (as the neighbouring tests
// do), and the run, which is started over the HTTP API.
import type {
  AgentMessage,
  AgentSession,
  AppInstance,
  ControlMessage,
  IngestRecord,
  JobAssignment,
  LeadV2,
  ProjectConfig,
  Verdict,
  VerifyPlanV2,
} from '@roverqa/shared';
import { type AttemptEnd, type InfraError, type Report, StreamRecord } from '@roverqa/shared';
import { expect } from 'vitest';
import { sentLeadInbox } from '../../src/engine/inbox.js';
import { leadChecks } from '../../src/engine/verification.js';
import { FakeAgent } from '../fake-agent.js';
import { appPerAgent, serverControl } from '../helpers/control.js';
import { fixtures } from '../helpers/env.js';
import { FakeRecordEngine, recordEngineConfig } from '../helpers/fake-record-engine.js';
import { frame, health, inputId, lead, plan, streamOf, verdict } from '../helpers/records.js';

export const PROJECT = 'prj_taskboard';
export const CHECKERS = ['engine', 'builtin'] as const;
export type Checker = (typeof CHECKERS)[number];
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };
const QUESTION = 'is the label cut off?';
const AT = '2026-12-01T10:00:00.000Z';

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Log = { level: string; msg: string; extra: Record<string, unknown> };
type RecordFrame = 'stream.record' | 'app.health' | 'job.outcome';
type PayloadOf<T extends AgentMessage['type']> = Extract<AgentMessage, { type: T }>['payload'];
type Assign = Extract<ControlMessage, { type: 'job.assign' }>;

const opened: { srv: Srv; agents: FakeAgent[] }[] = [];

/** Closes every agent and every control a test of this file started. Call it in `afterEach`. */
export async function closeAll(): Promise<void> {
  for (const o of opened.splice(0)) {
    for (const a of o.agents) await a.close();
    await o.srv.cleanup();
  }
}

// ------------------------------------------------------------------------------------------------------- control

const instance = (n: number): AppInstance => ({
  id: `app-${n}`,
  url: `http://app-${n}:8080`,
  reset_url: `http://app-${n}:8080/__reset`,
  reset_command: null,
  serves: 'all',
});

/**
 * A running control with one run of the project, checked by `checker`. `instances`: the project gets that many app
 * instances next to the agents, one per job; without it every agent has its own app.
 */
export async function start(checker: Checker, opts: { instances?: number } = {}) {
  const engine = new FakeRecordEngine();
  const logs: Log[] = [];
  const srv = await serverControl({
    log: (level, msg, extra) => void logs.push({ level, msg, extra: extra ?? {} }),
    ...(checker === 'engine'
      ? {
          config: recordEngineConfig(engine),
          env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
          fetch: (url: string | URL | Request, init?: RequestInit) => engine.fetch(String(url), init ?? {}),
        }
      : // No engine is configured, and nothing else is reachable either.
        { fetch: () => Promise.reject(new TypeError('fetch failed')) }),
  });
  const agents: FakeAgent[] = [];
  opened.push({ srv, agents });
  const ctl = srv.control;
  if (opts.instances) {
    const p = ctl.store.project(PROJECT);
    const instances = Array.from({ length: opts.instances }, (_, i) => instance(i + 1));
    ctl.store.putProject({
      ...p,
      reserve_verification_slots: 0,
      target: { ...p.target, app_mode: 'next_to_rover', instances },
    } as ProjectConfig);
  } else appPerAgent(ctl);

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(srv.url + path, {
      method,
      headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // biome-ignore lint/suspicious/noExplicitAny: the tests read loosely; the contract tests check the shapes.
    return { status: res.status, body: (await res.json()) as any };
  };
  const started = await api('POST', `/api/v1/projects/${PROJECT}/runs`, FLEET);
  expect(started.status).toBe(201);
  const run = started.body as { id: string; checker: string };
  expect(run.checker).toBe(checker);

  const sent = ctl.engineLeads.sent;
  const checks = leadChecks(ctl.checkerHost);
  if (!sent || !checks) throw new Error('control wired no leads as sent');
  return { checker, srv, ctl, engine, logs, agents, run, api, sent, checks, leads: ctl.store.leads };
}
export type World = Awaited<ReturnType<typeof start>>;

/**
 * One round of control's periodic work, now: the records of engine runs go to the engine, the leads of every checker
 * are read, every open check takes its steps, and waiting jobs are placed.
 */
export async function pass(w: World): Promise<void> {
  await forwarded(w);
  await w.sent.sync();
  for (let i = 0; i < 3; i++) await w.checks.advance();
  w.ctl.runs.tick();
}

/** Resolves when the engine has every record control holds for it. On a built-in run nothing is ever sent. */
export async function forwarded(w: World): Promise<void> {
  const records = w.ctl.engineFacts.records;
  if (!records) throw new Error('control wired no record forwarder');
  // A round that began before the last record was stored may be the one a call joins: ask until nothing waits.
  for (let i = 0; i < 20; i++) if ((await records.flush()).waiting === 0) return;
  throw new Error(`records still wait for the engine: ${records.stopped() ?? 'no reason given'}`);
}

/** The lead as the one inbox shows it. */
export function inboxItem(w: World, leadId: string) {
  const found = inbox(w).find((l) => l.lead_id === leadId);
  if (!found) throw new Error(`the inbox has no lead ${leadId}`);
  return found;
}

/** Every lead in the one inbox, group by group. */
export function inbox(w: World) {
  return sentLeadInbox(w.leads, PROJECT, w.sent.waiting(PROJECT)).groups.flatMap((g) => g.leads);
}

/** What control logged as an agent protocol error. A healthy exchange has none. */
export const protocolErrors = (w: World) => w.logs.filter((l) => l.msg === 'agent protocol error').map((l) => l.extra.message);

// --------------------------------------------------------------------------------------------------------- agent

export async function connect(w: World, name = 'agent'): Promise<FakeAgent> {
  const agent = new FakeAgent({ url: w.srv.url, token: w.srv.agentToken, name });
  w.agents.push(agent);
  const welcome = await agent.connect();
  expect(welcome.type).toBe('welcome');
  return agent;
}

const taken = new WeakMap<FakeAgent, number>();

/** The next `job.assign` the agent has not taken yet, accepted. */
export async function takeJob(agent: FakeAgent): Promise<JobAssignment> {
  const m = (await agent.waitFor((f) => f.type === 'job.assign', { since: taken.get(agent) ?? 0 })) as Assign;
  taken.set(agent, agent.received.indexOf(m) + 1);
  agent.durable('job.accepted', { job_id: m.payload.job.id });
  return m.payload;
}

/** Sends a record frame the way the agent's outbox does: durable, numbered, sent again until acked. */
function send<T extends RecordFrame>(agent: FakeAgent, type: T, payload: PayloadOf<T>): number {
  const seq = agent.nextSeq++;
  agent.outbox.push({ seq, type: type as never, payload });
  agent.sendRaw(type, payload, seq);
  return seq;
}

/**
 * Resolves when control acked the frame. A control that closes the connection instead (a protocol error) fails the
 * test here with what it said, so a frame control refuses is a failure and not a wait until the timeout.
 */
export async function delivered(w: World, agent: FakeAgent, seq: number): Promise<void> {
  const closed = agent.waitClose().then((code) => {
    throw new Error(`control closed the connection (${code}) before it acked frame ${seq}: ${protocolErrors(w).join('; ') || 'no reason'}`);
  });
  await Promise.race([agent.acked(seq), closed]);
}

export async function sendRecords(w: World, agent: FakeAgent, jobId: string, records: readonly StreamRecord[]): Promise<void> {
  let last = 0;
  for (const record of records) last = send(agent, 'stream.record', { job_id: jobId, record });
  if (last) await delivered(w, agent, last);
}

let sessions = 0;

/**
 * The job starts to run and its agent begins a session. An agent counts the sessions of a job from 1, and from 1
 * again when the job is run again. Returns the session as sent and the seq of its frame.
 */
export async function beginSession(w: World, agent: FakeAgent, assign: JobAssignment, index = 1) {
  const base = fixtures().sessions[0];
  if (!base || !agent.agentId) throw new Error('no session to start from');
  const session: AgentSession = {
    ...base,
    id: `ses_e2e${(++sessions).toString().padStart(6, '0')}`,
    job_id: assign.job.id,
    agent_id: agent.agentId,
    index,
    started_at: AT,
    ended_at: null,
    end_reason: null,
    app_instance_id: assign.app?.instance_id ?? null,
  };
  agent.durable('job.status', { job_id: assign.job.id, status: 'running', detail: null });
  const seq = agent.durable('session.started', { session });
  await delivered(w, agent, seq);
  return { session, seq };
}

/** The agent says how its job ended: the outcome record, then the status. */
export async function endJob(w: World, agent: FakeAgent, jobId: string): Promise<void> {
  send(agent, 'job.outcome', { job_id: jobId, outcome: { type: 'completed' } });
  await delivered(w, agent, agent.durable('job.status', { job_id: jobId, status: 'completed', detail: null }));
}

let measurements = 0;

function measurement(answer: 'yes' | 'no', at: string, question = QUESTION) {
  return {
    id: `mes_${(++measurements).toString().padStart(6, '0')}`,
    instrument: 'vision_question',
    question,
    frames: [at],
    answer: { known: true, value: answer, confidence: 0.9, source: 'vision_question' },
  };
}

/** The app instance the records of a job name: its own instance when it has one. */
const environmentOf = (assign: JobAssignment) =>
  assign.app?.instance_id ? { environment: { viewport: { w: 1280, h: 720 }, app_instance: assign.app.instance_id } } : {};

/**
 * What an agent records in a session of discovery: three inputs on one stream and two reports at the last one. The
 * first report carries a check that said yes (a claim a checker can take further), the second carries none.
 */
export function discovered(assign: JobAssignment) {
  const s = streamOf();
  const inputs = [0, 1, 2].map((i) => s.input(i, { target: { said: `control ${i}` }, ...environmentOf(assign) }));
  const last = inputs[2];
  if (!last) throw new Error('no input');
  const report = (measured: boolean): Report => {
    const base = s.report(inputId(last));
    if (base.type !== 'report') throw new Error('not a report');
    return { ...base.report, measurements: (measured ? [measurement('yes', frame(3))] : []) as Report['measurements'] };
  };
  const [claimed, bare] = [report(true), report(false)];
  const records = [...inputs, ...[claimed, bare].map((r) => StreamRecord.parse({ type: 'report', report: r }))];
  return { stream: s.stream, inputs, claimed, bare, records };
}

/**
 * What an agent records when it replays a plan once: one input per step on a stream of its own, and the attempt end
 * with the measurements the plan wanted, each answered `answer`.
 */
export function attempted(assign: JobAssignment, answer: 'yes' | 'no' = 'yes') {
  const p = assign.plan;
  if (!p) throw new Error(`the job ${assign.job.id} carries no plan`);
  const s = streamOf();
  const inputs = p.steps.map((step, i) => s.input(i, { kind: step.kind, target: { said: step.target.said }, ...environmentOf(assign) }));
  const base = s.attemptEnd(p.plan_id, `att:${assign.job.id}`);
  if (base.type !== 'attempt_end') throw new Error('not an attempt end');
  const end: AttemptEnd = {
    ...base.attempt_end,
    steps: inputs.map((input, step) => ({
      step,
      input_ids: [inputId(input)],
      located: { known: true, value: true, confidence: 1, source: 'replay' },
    })),
    measurements: p.measurements_wanted.map((m) => measurement(answer, frame(inputs.length), m.question)) as AttemptEnd['measurements'],
  } as AttemptEnd;
  return { stream: s.stream, inputs, end, records: [...inputs, StreamRecord.parse({ type: 'attempt_end', attempt_end: end })] };
}

/** The agent's own start check of its job's app: the screen after sign-in is blank. */
export async function reportsBlankStart(w: World, agent: FakeAgent, assign: JobAssignment): Promise<void> {
  const blank = health('unhealthy', {
    check: 'start_screen',
    reporter: 'agent',
    ...(assign.app?.instance_id ? { app_instance: assign.app.instance_id } : {}),
  });
  await delivered(w, agent, send(agent, 'app.health', { job_id: assign.job.id, health: blank }));
}

export const BLANK = 'the app shows a blank page after sign-in';

/** The agent ends its job blocked: the app is what stopped it. */
export async function endsBlockedByApp(w: World, agent: FakeAgent, assign: JobAssignment): Promise<void> {
  const infra_error: InfraError = {
    service: 'app',
    kind: 'network',
    http_status: null,
    provider_message: BLANK,
    endpoint: assign.app?.url ?? null,
    retry_at: null,
    at: AT,
  };
  const seq = agent.durable('job.status', { job_id: assign.job.id, status: 'blocked', detail: BLANK, infra_error });
  await delivered(w, agent, seq);
}

// ------------------------------------------------------------------------------------------- the recorded engine

const healthOf = (r: IngestRecord) => (r.app_health.result.known ? r.app_health.result.value : 'unknown');

/**
 * The recorded engine raises a lead for every report control sent it and it has no lead for yet: a claim, triggered
 * by the input the report was made at. A report with a measurement passes the gate and gets a plan; one without is
 * held. A report that came with an unhealthy app instance raises nothing.
 */
export function engineRaises(w: World): LeadV2[] {
  const had = w.engine.leads.get(PROJECT) ?? [];
  const raised: LeadV2[] = [];
  for (const r of w.engine.records) {
    if (r.record.type !== 'report' || healthOf(r) === 'unhealthy') continue;
    const report = r.record.report;
    if ([...had, ...raised].some((l) => l.report_id === report.id)) continue;
    const n = had.length + raised.length;
    const l = lead({
      id: `lead:${report.id}`,
      oracle: 'claim',
      report_id: report.id,
      key: `k:${report.id}`,
      defect_key: { class: 'claim', anchor: { type: 'element', value: `el:${n}` } },
      trigger: { input_id: report.at_input, seen_at_input_id: report.at_input, setup: [] },
      gate: report.measurements.length ? { type: 'passed' } : { type: 'held', reason: 'evidence_missing' },
    });
    raised.push(l);
    if (l.gate.type === 'passed') w.engine.plans.set(l.id, plan({ plan_id: `plan:${l.id}`, lead_id: l.id }));
  }
  w.engine.leads.set(PROJECT, [...had, ...raised]);
  return raised;
}

/**
 * The recorded engine judges the plan a replay job ran, from the records of that job control sent it. Records that
 * came with an unhealthy app instance say nothing about the lead: could not check, and the reason is the app. Else
 * every attempt end it got counts as an attempt that showed the defect. Null: it got no attempt end, and judges nothing.
 */
export function engineJudges(w: World, jobId: string, p: VerifyPlanV2): Verdict | null {
  const got = w.engine.records.filter((r) => r.job_id === jobId);
  const ends = got.flatMap((r) =>
    r.record.type === 'attempt_end' && r.record.attempt_end.plan_id === p.plan_id ? [r.record.attempt_end] : [],
  );
  if (ends.length === 0) return null;
  const sick = got.some((r) => healthOf(r) === 'unhealthy');
  const judged = verdict(sick ? 'could_not_check' : 'reproduced', sick ? [] : ends.map(() => 'violated' as const), {
    lead_id: p.lead_id,
    ...(sick ? { verdict: { type: 'could_not_check', reason: { known: false, reason: 'app_unhealthy' } } } : {}),
  });
  const value = { ...judged, attempts: judged.attempts.map((a, i) => ({ ...a, attempt_id: ends[i]?.attempt_id ?? a.attempt_id })) };
  w.engine.verdicts.set(p.plan_id, { known: true, value, confidence: 1, source: 'judge' });
  return value;
}

// ------------------------------------------------------------------------------------------------- the scenario

/** One replay of a plan, as it went over the wire. */
export interface Replay {
  assign: JobAssignment;
  plan: VerifyPlanV2;
  attempt: ReturnType<typeof attempted>;
}

/**
 * A discovery and a verification, end to end: a run starts, an agent takes its discovery job, records a session and
 * ends the job; a lead reaches the inbox; its check is asked for; every replay job the check queues reaches the agent
 * with its plan and is replayed, until the check has its verdict. The two checkers differ only in how each comes to
 * its lead and its verdict: the engine is sent the records and answers over HTTP, the built-in checker reads the
 * records control stored.
 */
export async function discoveryAndCheck(checker: Checker) {
  const w = await start(checker);
  const agent = await connect(w);
  const discovery = await takeJob(agent);
  const { session } = await beginSession(w, agent, discovery);
  const seen = discovered(discovery);
  await sendRecords(w, agent, discovery.job.id, seen.records);
  await endJob(w, agent, discovery.job.id);

  if (checker === 'engine') {
    await forwarded(w);
    engineRaises(w);
  }
  await pass(w);
  // The built-in checker names a lead after its report; the recorded engine does the same.
  const leadId = checker === 'engine' ? `lead:${seen.claimed.id}` : `lead:${seen.claimed.id.replace('_', ':')}`;
  const heldId = checker === 'engine' ? `lead:${seen.bare.id}` : `lead:${seen.bare.id.replace('_', ':')}`;

  const replays: Replay[] = [];
  while (w.leads.checksOf(PROJECT, leadId).at(-1)?.state !== 'judged') {
    if (replays.length >= 5) throw new Error(`the check of ${leadId} has no verdict after ${replays.length} replays`);
    const assign = await takeJob(agent);
    if (!assign.plan) throw new Error(`the job ${assign.job.id} reached the agent without a plan`);
    await beginSession(w, agent, assign);
    const attempt = attempted(assign);
    await sendRecords(w, agent, assign.job.id, attempt.records);
    await endJob(w, agent, assign.job.id);
    replays.push({ assign, plan: assign.plan, attempt });
    if (checker === 'engine') {
      await forwarded(w);
      engineJudges(w, assign.job.id, assign.plan);
    }
    await pass(w);
  }
  return { w, agent, discovery, session, seen, leadId, heldId, replays };
}
