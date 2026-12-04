// Records pass through control in order (I10): what an agent sends is stored as sent and, on an engine run, handed to
// the engine in the order of its stream, however long the engine is away. On a built-in run nothing is forwarded.
import type { AgentMessage, ControlMessage, IngestRecord, StreamRecord } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineCallError } from '../src/engine/client.js';
import { appHealthKey, healthToSend, RecordForwarder } from '../src/engine/facts.js';
import { agentFrames, RecordFrames } from '../src/ws/records.js';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl, testControl } from './helpers/control.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { APP, assignment, health, streamOf } from './helpers/records.js';

const healthOf = (r: IngestRecord) => (r.app_health.result.known ? r.app_health.result.value : 'unknown');

const PROJECT = 'prj_taskboard';
const FLEET = { fleet: [{ persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } }] };

type Srv = Awaited<ReturnType<typeof serverControl>>;
type Log = { level: string; msg: string; extra: Record<string, unknown> };
type RecordFrame = 'stream.record' | 'assignment.result' | 'app.health' | 'job.outcome';
type PayloadOf<T extends AgentMessage['type']> = Extract<AgentMessage, { type: T }>['payload'];

let srv: Srv | null = null;
const agents: FakeAgent[] = [];
afterEach(async () => {
  slowEngine = null;
  for (const a of agents.splice(0)) await a.close();
  await srv?.cleanup();
  srv = null;
});

/** A running control with an agent that holds one job of a run that just started. */
/** Set: every call to the engine waits for it first (a slow engine). */
let slowEngine: Promise<void> | null = null;

async function running(engine: FakeRecordEngine | null) {
  const logs: Log[] = [];
  const s = await serverControl({
    log: (level, msg, extra) => void logs.push({ level, msg, extra: extra ?? {} }),
    ...(engine
      ? {
          config: recordEngineConfig(engine),
          env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
          fetch: async (url: string | URL | Request, init?: RequestInit) => {
            await slowEngine;
            return engine.fetch(String(url), init ?? {});
          },
        }
      : {}),
  });
  srv = s;
  appPerAgent(s.control);
  const res = await fetch(`${s.url}/api/v1/projects/${PROJECT}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${s.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(FLEET),
  });
  expect(res.status).toBe(201);
  const run = (await res.json()) as { id: string; checker: string };
  const { agent, welcome, jobId } = await holdJob(s);
  return { ctl: s.control, run, agent, welcome, jobId, logs, records: forwarder(s) };
}

async function holdJob(s: Srv) {
  const agent = new FakeAgent({ url: s.url, token: s.agentToken });
  agents.push(agent);
  const welcome = await agent.connect();
  const assign = await agent.waitFor((m) => m.type === 'job.assign', { includePast: true });
  if (assign.type !== 'job.assign') throw new Error('no job');
  const jobId = assign.payload.job.id;
  agent.durable('job.accepted', { job_id: jobId });
  return { agent, welcome, jobId };
}

function forwarder(s: Srv): RecordForwarder {
  const f = s.control.recordForwarder;
  if (!f) throw new Error('control wired no record forwarder');
  return f;
}

/** Sends a record frame the way the agent's outbox does: durable, numbered, sent again until acked. */
function send<T extends RecordFrame>(agent: FakeAgent, type: T, payload: PayloadOf<T>): number {
  const seq = agent.nextSeq++;
  agent.outbox.push({ seq, type: type as never, payload });
  agent.sendRaw(type, payload, seq);
  return seq;
}

async function sendRecords(agent: FakeAgent, jobId: string, records: readonly StreamRecord[]): Promise<void> {
  let last = 0;
  for (const record of records) last = send(agent, 'stream.record', { job_id: jobId, record });
  await agent.acked(last);
}

const sent = (engine: FakeRecordEngine) => engine.records.map((r) => r.record);

describe('records pass through control in order', () => {
  it('records received while the engine is down are delivered later, complete and in the same order', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    expect(c.run.checker).toBe('engine');
    const a = streamOf();
    const first = [a.input(0), a.input(1)];
    await sendRecords(c.agent, c.jobId, first);
    await c.records.flush();
    expect(sent(engine)).toEqual(first);

    engine.down = true;
    const b = streamOf(undefined, '2026-12-01T10:05:00.000Z');
    // The same stream under its next act, after a hole the agent reported.
    const next = streamOf(a.stream);
    const later = [a.input(2), b.input(0), a.act(0, 2), a.gap(2), b.rejected(), next.input(4), b.input(1)];
    await sendRecords(c.agent, c.jobId, later);
    const down = await c.records.flush();
    expect(down.stopped).not.toBeNull();
    expect(down.waiting).toBe(later.length);
    expect(sent(engine)).toEqual(first);
    // Kept across any number of tries, with no time limit: nothing is dropped and nothing is marked as taken.
    for (let i = 0; i < 5; i++) await c.records.flush();
    expect(c.records.waiting()).toBe(later.length);
    expect(c.records.stopped()).not.toBeNull();
    expect(c.ctl.store.records.stream(a.stream)?.forward.failures).toBeGreaterThan(0);

    engine.down = false;
    // The client rests after calls that failed in a row; the health probe that gets an answer ends the rest.
    await c.ctl.engine.check();
    // A round that began before the engine was back may still be the one a call joins: ask until one began after.
    await expect.poll(async () => (await c.records.flush()).waiting, { timeout: 10_000, interval: 50 }).toBe(0);
    const perStream = (stream: string, all: readonly StreamRecord[]) => all.filter((r) => JSON.stringify(r).includes(stream));
    for (const s of [a.stream, b.stream]) {
      const got = engine.records.filter((r) => JSON.stringify(r.record).includes(s));
      expect(got.map((r) => r.record)).toEqual(perStream(s, [...first, ...later]));
      expect(got.map((r) => r.record_no)).toEqual(got.map((_, i) => i));
    }
    expect(engine.records.length).toBe(first.length + later.length);
    expect(engine.records.every((r) => r.project_id === PROJECT && r.run_id === c.run.id && r.job_id === c.jobId)).toBe(true);
    expect(c.records.stopped()).toBeNull();
  });

  it('on a built-in run nothing is forwarded: the records are stored and the engine is never sent one', async () => {
    const engine = new FakeRecordEngine();
    engine.v1.versions = [1];
    const c = await running(engine);
    expect(c.run.checker).toBe('builtin');
    const a = streamOf();
    await sendRecords(c.agent, c.jobId, [a.input(0), a.input(1), a.act(0, 1)]);
    // The engine learns the records contract while the run goes on: the run stays built-in, its records stay here.
    engine.v1.versions = [1, 2];
    await c.ctl.engine.check();
    const res = await c.records.flush();
    expect(res).toMatchObject({ sent: 0, waiting: 0, stopped: null });
    expect(engine.batches).toEqual([]);
    expect(engine.calls.filter((call) => call.includes('/records'))).toEqual([]);
    expect(c.ctl.store.records.recordsOfJob(c.jobId).length).toBe(3);
    expect(c.ctl.store.records.stream(a.stream)?.checker).toBe('builtin');
  });

  it('a rejected record is stored and visible, not dropped, and reaches the engine in its place as it was sent', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const a = streamOf();
    const raw = { kind: 'press', frames: 'none', note: 'kept as it came' };
    const records = [a.input(0), a.rejected(raw), a.input(1)];
    await sendRecords(c.agent, c.jobId, records);
    const stored = c.ctl.store.records.recordsOfJob(c.jobId, ['rejected']);
    expect(stored.map((r) => [r.record_no, r.record])).toEqual([[1, records[1]]]);
    expect(c.logs.filter((l) => l.level === 'warn' && l.msg.includes('stored as rejected')).map((l) => l.extra)).toEqual([
      expect.objectContaining({ job_id: c.jobId, stream: a.stream, record_no: 1, kind: 'input' }),
    ]);
    await c.records.flush();
    expect(sent(engine)).toEqual(records);
  });

  it('a record sent again after a lost ack is stored once and forwarded once', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const a = streamOf();
    c.agent.dropAcks = true;
    const records = [a.input(0), a.input(1)];
    for (const record of records) send(c.agent, 'stream.record', { job_id: c.jobId, record });
    await c.agent.waitFor((m) => m.type === 'ack' && m.payload.up_to_seq >= c.agent.nextSeq - 1);
    await c.agent.kill();
    c.agent.dropAcks = false;
    await c.agent.connect();
    await sendRecords(c.agent, c.jobId, [a.input(2)]);
    await c.records.flush();
    expect(c.ctl.store.records.recordsOfJob(c.jobId).length).toBe(3);
    expect(engine.records.map((r) => r.record_no)).toEqual([0, 1, 2]);
  });

  it('every forwarded record carries the health of its app instance: unhealthy when a check says so, unknown when nobody checked', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const a = streamOf();
    await sendRecords(c.agent, c.jobId, [a.input(0)]);
    await c.records.flush();
    expect(engine.records[0]?.app_health).toMatchObject({ app_instance: APP, result: { known: false, reason: 'not_tracked' } });

    const blank = health('unhealthy', { check: 'start_screen', reporter: 'agent', at: '2026-12-01T10:00:01.000Z' });
    const reach = health('healthy', { reporter: 'agent', at: '2026-12-01T10:00:02.000Z' });
    send(c.agent, 'app.health', { job_id: c.jobId, health: blank });
    send(c.agent, 'app.health', { job_id: c.jobId, health: reach });
    await sendRecords(c.agent, c.jobId, [a.input(1)]);
    await c.records.flush();
    // The checks are kept for the app of this job, and go out under the name its records use.
    const key = appHealthKey(c.ctl.store.job(c.jobId));
    expect(c.ctl.store.appHealth.of(key)).toEqual([reach, blank].map((h) => ({ ...h, app_instance: key })));
    expect(c.ctl.store.appHealth.of(APP)).toEqual([]);
    // The newest check is the instance's state: the later healthy reach, not the earlier blank start screen.
    expect(engine.records[1]?.app_health).toEqual(reach);
    expect(healthToSend({ of: () => [reach, blank] }, key, APP, reach.at)).toEqual(reach);
    expect(healthToSend({ of: () => [blank] }, key, APP, reach.at)).toEqual(blank);
  });

  it('a check that arrives after every record of a stream went out reaches the engine too: the last record goes once more, with it', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const a = streamOf();
    await sendRecords(c.agent, c.jobId, [a.input(0), a.input(1)]);
    await c.records.flush();
    expect(engine.records).toHaveLength(2);
    expect(c.records.waiting()).toBe(0);
    const before = engine.batches.length;
    const blank = health('unhealthy', { check: 'start_screen', reporter: 'agent', at: '2026-12-01T10:00:01.000Z' });
    send(c.agent, 'app.health', { job_id: c.jobId, health: blank });
    await c.agent.acked(send(c.agent, 'app.health', { job_id: c.jobId, health: blank }));
    for (let i = 0; i < 20 && c.records.waiting() > 0; i++) await c.records.flush();
    // The stream's last record, once more, with the check; the engine already has the record itself.
    const again = engine.batches.slice(before);
    expect(again.flatMap((b) => b.map((r) => [r.record_no, healthOf(r)]))).toEqual([[1, 'unhealthy']]);
    expect(engine.records).toHaveLength(2);
    // The same check again changes nothing: nothing is sent for it.
    expect(c.records.waiting()).toBe(0);
  });

  it('a check that arrives while the last record of a stream is at the engine is not lost: the record goes once more, with it', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    // The engine is slow: the stream's one record, with nobody's check yet, is on its way to it.
    let release = () => {};
    slowEngine = new Promise<void>((r) => {
      release = r;
    });
    await sendRecords(c.agent, c.jobId, [streamOf().input(0)]);
    const blank = health('unhealthy', { check: 'start_screen', reporter: 'agent', at: '2026-12-01T10:00:01.000Z' });
    await c.agent.acked(send(c.agent, 'app.health', { job_id: c.jobId, health: blank }));
    expect(engine.batches).toHaveLength(0);
    slowEngine = null;
    release();
    for (let i = 0; i < 20 && (c.records.waiting() > 0 || engine.batches.length < 2); i++) await c.records.flush();
    // The record as it left, then once more with the check that landed meanwhile; the engine has the record once.
    expect(engine.batches.map((b) => b.map((r) => [r.record_no, healthOf(r)]))).toEqual([[[0, 'unknown']], [[0, 'unhealthy']]]);
    expect(engine.records).toHaveLength(1);
    expect(c.records.waiting()).toBe(0);
  });

  it('two apps with the same name keep their own health: a healthy check of one never hides the unhealthy check of the other', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const mine = c.ctl.store.job(c.jobId);
    // Another job, on another app that happens to carry the same name (each agent starts its own).
    const other = { ...mine, id: 'job_someoneelse1' };
    expect(appHealthKey(other)).not.toBe(appHealthKey(mine));
    expect(appHealthKey({ ...mine, app_instance: { id: 'default' } })).not.toBe(
      appHealthKey({ ...mine, project_id: 'prj_other', app_instance: { id: 'default' } }),
    );
    const a = streamOf();
    send(c.agent, 'app.health', { job_id: c.jobId, health: health('unhealthy', { reporter: 'agent', at: '2026-12-01T10:00:01.000Z' }) });
    await sendRecords(c.agent, c.jobId, [a.input(0)]);
    // The other app is checked later, under the same name, and is fine.
    const fine = health('healthy', { reporter: 'agent', at: '2026-12-01T10:00:05.000Z' });
    c.ctl.store.appHealth.put({ ...fine, app_instance: appHealthKey(other) as never }, '2026-12-01T10:00:05.000Z');
    await c.records.flush();
    expect(engine.records[0]?.app_health).toMatchObject({ app_instance: APP, result: { known: true, value: 'unhealthy' } });
  });
});

describe('the record frames of an agent are routed to their modules', () => {
  it('the welcome lists the record frames and the assignment request, so an agent sends them', async () => {
    const c = await running(null);
    if (c.welcome.type !== 'welcome') throw new Error('not welcomed');
    expect(c.welcome.payload.accepted_frames).toEqual(
      expect.arrayContaining(['stream.record', 'assignment.result', 'app.health', 'job.outcome', 'assignment.request']),
    );
  });

  it('a result, a health check and an outcome are stored as sent and handed to the handler of their module', async () => {
    const c = await running(null);
    const seen: string[] = [];
    const frames = agentFrames(c.ctl.checkerHost);
    frames.on('record', (job, _record, at) => void seen.push(`record ${job.job_id} ${at.record_no} ${at.stored}`));
    frames.on('assignmentResult', (_job, result, of) => void seen.push(`result ${result.result.type} ${of.stored}`));
    frames.on('jobOutcome', (_job, outcome) => void seen.push(`outcome ${outcome.type}`));
    expect(() => frames.on('jobOutcome', () => {})).toThrow(/already has a handler/);
    // The health frame has its owner already: the health of app instances (health/instances.ts).
    expect(() => frames.on('appHealth', () => {})).toThrow(/already has a handler/);

    const opened = assignment(c.jobId);
    c.ctl.store.assignments.open(opened, { project_id: PROJECT, run_id: c.run.id }, '2026-12-01T10:00:00.000Z');
    const a = streamOf();
    const result = { assignment_id: opened.id, result: { type: 'skipped' as const, reason_code: 'other' as const } };
    const check = health('healthy', { reporter: 'agent' });
    send(c.agent, 'stream.record', { job_id: c.jobId, record: a.input(0) });
    send(c.agent, 'assignment.result', { job_id: c.jobId, result });
    send(c.agent, 'assignment.result', { job_id: c.jobId, result });
    send(c.agent, 'app.health', { job_id: c.jobId, health: check });
    const last = send(c.agent, 'job.outcome', { job_id: c.jobId, outcome: { type: 'completed' } });
    await c.agent.acked(last);

    expect(seen).toEqual([`record ${c.jobId} 0 true`, 'result skipped true', 'result skipped false', 'outcome completed']);
    expect(c.ctl.store.assignments.get(opened.id)?.result).toEqual(result.result);
    const key = appHealthKey(c.ctl.store.job(c.jobId));
    expect(c.ctl.store.appHealth.latest(key)).toEqual({ ...check, app_instance: key });
    expect(c.ctl.store.job(c.jobId).outcome).toEqual({ type: 'completed' });
  });

  it('a request for an assignment is always answered: with none until one is open for the job, then with that one', async () => {
    const c = await running(null);
    const offer = async (requestId: string) => {
      c.agent.sendRaw('assignment.request', { request_id: requestId, job_id: c.jobId });
      const m = await c.agent.waitFor((f) => f.type === 'assignment.offer' && f.payload.request_id === requestId);
      return (m as Extract<ControlMessage, { type: 'assignment.offer' }>).payload;
    };
    expect(await offer('req-1')).toEqual({ request_id: 'req-1', job_id: c.jobId });
    const opened = assignment(c.jobId);
    c.ctl.store.assignments.open(opened, { project_id: PROJECT, run_id: c.run.id }, '2026-12-01T10:00:00.000Z');
    expect(await offer('req-2')).toEqual({ request_id: 'req-2', job_id: c.jobId, assignment: opened });
    // A job that is not this agent's gets no assignment, and the agent still gets its answer.
    c.agent.sendRaw('assignment.request', { request_id: 'req-3', job_id: 'job_someoneelse1' });
    const other = await c.agent.waitFor((f) => f.type === 'assignment.offer' && f.payload.request_id === 'req-3');
    expect(other.payload).toEqual({ request_id: 'req-3', job_id: 'job_someoneelse1' });
  });

  it('a record frame about a job that is not the agent’s own is acked and stored nowhere; so is a host check an agent claims', async () => {
    const c = await running(null);
    const a = streamOf();
    send(c.agent, 'stream.record', { job_id: 'job_someoneelse1', record: a.input(0) });
    send(c.agent, 'job.outcome', { job_id: 'job_someoneelse1', outcome: { type: 'completed' } });
    const last = send(c.agent, 'app.health', { job_id: c.jobId, health: health('unhealthy') });
    await c.agent.acked(last);
    expect(c.ctl.store.records.stream(a.stream)).toBeNull();
    expect(c.ctl.store.appHealth.all()).toEqual([]);
    expect(c.logs.filter((l) => l.msg.includes('outside its own jobs')).length).toBe(3);
  });

  it('a result that names another job’s assignment closes nothing: the frame is dropped and that assignment stays open', async () => {
    const c = await running(null);
    const theirs = assignment('job_someoneelse1');
    c.ctl.store.assignments.open(theirs, { project_id: PROJECT, run_id: c.run.id }, '2026-12-01T10:00:00.000Z');
    const result = { assignment_id: theirs.id, result: { type: 'skipped' as const, reason_code: 'other' as const } };
    const last = send(c.agent, 'assignment.result', { job_id: c.jobId, result });
    await c.agent.acked(last);
    expect(c.ctl.store.assignments.get(theirs.id)?.result ?? null).toBeNull();
    expect(c.logs.filter((l) => l.msg.includes('outside its own jobs')).map((l) => l.extra.type)).toEqual(['assignment.result']);
  });

  it('an agent reports health only for the app instance of its own job, and what it reports is kept for that app alone', async () => {
    const c = await running(null);
    const job = c.ctl.store.job(c.jobId);
    // The job runs on an instance of its own: a check about any other instance is not its to report.
    c.ctl.store.putJob({ ...job, app_instance: { id: 'inst_own', url: 'http://app.test:3000' } });
    send(c.agent, 'app.health', { job_id: c.jobId, health: health('unhealthy', { reporter: 'agent', app_instance: 'inst_other' }) });
    const own = health('healthy', { reporter: 'agent', app_instance: 'inst_own' });
    const last = send(c.agent, 'app.health', { job_id: c.jobId, health: own });
    await c.agent.acked(last);
    const key = appHealthKey(c.ctl.store.job(c.jobId));
    expect(c.ctl.store.appHealth.all()).toEqual([{ ...own, app_instance: key }]);
    expect(key).toContain(job.project_id);
    expect(c.logs.filter((l) => l.msg.includes('outside its own jobs')).length).toBe(1);
  });

  it('a record is stored and counted as received in one step: when the count fails, the record is not kept', async () => {
    const c = await running(null);
    const store = c.ctl.store;
    const frames = new RecordFrames({
      store,
      now: () => '2026-12-01T10:00:00.000Z',
      log: () => {},
      atomically: (fn) => c.ctl.db.transaction(fn)(),
    });
    const a = streamOf();
    const failing = frames.record('agt_someone', c.jobId, a.gap(0), () => {
      throw new Error('the seq was not written');
    });
    await expect(failing).rejects.toThrow('the seq was not written');
    expect(store.records.recordsOfJob(c.jobId)).toEqual([]);
    expect(store.records.stream(a.stream)).toBeNull();
  });

  it('a record without an id is stored once however its module fails: a gap and a rejected record are never doubled by a resend', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    let failures = 0;
    agentFrames(c.ctl.checkerHost).on('record', (_job, record) => {
      if (record.type === 'input') return;
      failures++;
      throw new Error('the module is not ready');
    });
    const a = streamOf();
    const records = [a.input(0), a.rejected({ kind: 'press', note: 'kept as it came' }), a.gap(0), a.input(1)];
    await sendRecords(c.agent, c.jobId, records);
    expect(failures).toBe(2);
    expect(c.agent.closeCode).toBeNull();
    expect(c.ctl.store.records.recordsOfJob(c.jobId).map((r) => [r.record_no, r.record.type])).toEqual([
      [0, 'input'],
      [1, 'rejected'],
      [2, 'gap'],
      [3, 'input'],
    ]);
    expect(c.logs.filter((l) => l.msg.includes('the module that takes records failed')).length).toBe(2);
    await c.records.flush();
    expect(sent(engine)).toEqual(records);
  });
});

describe('the record forwarder', () => {
  function setup() {
    const t = testControl();
    const store = t.ctl.store;
    const taken: IngestRecord[][] = [];
    const engine = {
      enabled: true,
      refuse: null as ((batch: readonly IngestRecord[]) => EngineCallError | null) | null,
      ingestRecords(batch: readonly IngestRecord[]) {
        // A switched-off engine: the client sends nothing and says so.
        const no = engine.enabled ? (engine.refuse?.(batch) ?? null) : new EngineCallError('disabled', 'the engine is disabled');
        if (no) return Promise.reject(no);
        taken.push([...batch]);
        return Promise.resolve({
          accepted: batch.length,
          duplicates: 0,
          start_screens: batch
            .filter((r) => r.record_no === 0)
            .map((r) => ({ stream: streamIdOf(r.record), start_screen: { known: false as const, reason: 'no_prior' as const } })),
        });
      },
    };
    const owner = (jobId: string, checker: 'engine' | 'builtin') => ({ project_id: PROJECT, run_id: null, job_id: jobId, checker });
    const f = new RecordForwarder({
      store: {
        records: store.records,
        appHealth: store.appHealth,
        job: () => ({ app_instance: null }) as never,
        project: () => ({ target: { app_mode: 'inside_agent' } }) as never,
      },
      engine,
      clock: t.ctl.clock,
    });
    return { t, store, engine, taken, owner, f };
  }
  const streamIdOf = (r: StreamRecord) => (r.type === 'input' ? r.input.stream : (undefined as never));
  let open: ReturnType<typeof testControl> | null = null;
  afterEach(() => {
    open?.close();
    open = null;
  });

  it('a stream the engine refuses keeps its records and does not hold back the streams after it', async () => {
    const s = setup();
    open = s.t;
    const a = streamOf(undefined, '2026-12-01T10:00:00.000Z');
    const b = streamOf(undefined, '2026-12-01T10:01:00.000Z');
    s.store.records.append(s.owner('job_aaaa0001', 'engine'), a.input(0), 't0');
    s.store.records.append(s.owner('job_bbbb0001', 'engine'), b.input(0), 't1');
    s.engine.refuse = (batch) =>
      batch[0]?.job_id === 'job_aaaa0001' ? new EngineCallError('conflict', 'another record under this number', 409) : null;
    const res = await s.f.flush();
    expect(res).toMatchObject({ sent: 1, waiting: 1, stopped: null, refused: [a.stream] });
    expect(s.store.records.stream(a.stream)?.forward).toMatchObject({ failures: 1, error: 'another record under this number' });
    expect(s.store.records.stream(b.stream)?.forwarded_no).toBe(0);
    // What the engine said about the screen a stream starts on is kept as sent.
    expect(s.store.records.stream(b.stream)?.start_screen).toEqual({ known: false, reason: 'no_prior' });
    s.engine.refuse = null;
    expect(await s.f.flush()).toMatchObject({ sent: 1, waiting: 0, refused: [] });
  });

  it('an engine that does not answer stops the round: no later stream is sent ahead of an earlier one', async () => {
    const s = setup();
    open = s.t;
    const a = streamOf(undefined, '2026-12-01T10:00:00.000Z');
    const b = streamOf(undefined, '2026-12-01T10:01:00.000Z');
    s.store.records.append(s.owner('job_aaaa0001', 'engine'), a.input(0), 't0');
    s.store.records.append(s.owner('job_bbbb0001', 'engine'), b.input(0), 't1');
    let calls = 0;
    s.engine.refuse = () => (calls++ === 0 ? new EngineCallError('network', 'fetch failed') : null);
    expect(await s.f.flush()).toMatchObject({ sent: 0, waiting: 2, stopped: 'fetch failed' });
    expect(s.taken).toEqual([]);
    expect(await s.f.flush()).toMatchObject({ sent: 2, waiting: 0, stopped: null });
    expect(s.taken.map((batch) => batch[0]?.job_id)).toEqual(['job_aaaa0001', 'job_bbbb0001']);
  });

  it('a long stream goes in batches, each from where the last one ended, and a switched-off engine is sent nothing', async () => {
    const s = setup();
    open = s.t;
    const a = streamOf();
    for (let i = 0; i < 1203; i++) s.store.records.append(s.owner('job_aaaa0001', 'engine'), a.input(i), 't0');
    s.engine.enabled = false;
    expect(await s.f.flush()).toMatchObject({ sent: 0, waiting: 1203 });
    s.engine.enabled = true;
    // Two calls at once are one round.
    const [one, two] = await Promise.all([s.f.flush(), s.f.flush()]);
    expect(one).toBe(two);
    expect(s.taken.map((batch) => [batch[0]?.record_no, batch.length])).toEqual([
      [0, 500],
      [500, 500],
      [1000, 203],
    ]);
  });
});
