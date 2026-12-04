// Assignment on known targets: an agent asks for an assignment, control asks the checker of the job for targets with
// the id of the asking job, opens one assignment and records its result. A checker that cannot answer leaves the
// job unassigned and is shown as that, never as "nothing left to try".
import type {
  AgentMessage,
  Assignment,
  AssignmentResult,
  ControlMessage,
  InputId,
  Job,
  StreamRecord,
  Target,
  Targets,
} from '@roverqa/shared';
import { known as knownValue, MapSnapshotV2, newRecordId } from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type TargetAssignments, targetAssignments } from '../src/steering/steering.js';
import { FakeAgent } from './fake-agent.js';
import { appPerAgent, serverControl } from './helpers/control.js';
import { FakeRecordEngine, recordEngineConfig } from './helpers/fake-record-engine.js';
import { assignment, inputId, streamOf, target } from './helpers/records.js';

const PROJECT = 'prj_taskboard';
const explorer = { persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } };

type Srv = Awaited<ReturnType<typeof serverControl>>;
type AssignmentOutcome = AssignmentResult['result'];
type Offer = Extract<ControlMessage, { type: 'assignment.offer' }>['payload'];
type ResultPayload = Extract<AgentMessage, { type: 'assignment.result' }>['payload'];

let srv: Srv | null = null;
const agents: FakeAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await srv?.cleanup();
  srv = null;
});

/** A running control on an engine run, with an agent that holds the one job of the run. */
async function running(engine: FakeRecordEngine, jobs = 1) {
  const s = await serverControl({
    config: recordEngineConfig(engine),
    env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
    fetch: (url: string | URL | Request, init?: RequestInit) => engine.fetch(String(url), init ?? {}),
  });
  srv = s;
  appPerAgent(s.control);
  const res = await fetch(`${s.url}/api/v1/projects/${PROJECT}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${s.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fleet: [{ ...explorer, count: jobs }] }),
  });
  expect(res.status).toBe(201);
  const run = (await res.json()) as { id: string; checker: string };
  expect(run.checker).toBe('engine');
  const held = [await holdJob(s)];
  const targets = targetAssignments(s.control.checkerHost);
  if (!targets) throw new Error('control wired no target assignments');
  return { ctl: s.control, run, held, targets };
}

async function holdJob(s: Srv) {
  const agent = new FakeAgent({ url: s.url, token: s.agentToken });
  agents.push(agent);
  await agent.connect();
  const assign = await agent.waitFor((m) => m.type === 'job.assign', { includePast: true });
  if (assign.type !== 'job.assign') throw new Error('no job');
  const jobId = assign.payload.job.id;
  agent.durable('job.accepted', { job_id: jobId });
  return { agent, jobId };
}

let requests = 0;
/** The agent asks for an assignment and gets its answer: an assignment, or none. */
async function ask(h: { agent: FakeAgent; jobId: string }): Promise<Assignment | null> {
  const requestId = `req-${++requests}`;
  h.agent.sendRaw('assignment.request', { request_id: requestId, job_id: h.jobId });
  const m = await h.agent.waitFor((f) => f.type === 'assignment.offer' && f.payload.request_id === requestId);
  return ((m as Extract<ControlMessage, { type: 'assignment.offer' }>).payload as Offer).assignment ?? null;
}

/** The agent reports what it did with an assignment, durably, and control has taken it. */
async function report(h: { agent: FakeAgent; jobId: string }, of: Assignment, result: AssignmentOutcome): Promise<void> {
  const payload: ResultPayload = { job_id: h.jobId, result: { assignment_id: of.id, result } };
  const seq = h.agent.nextSeq++;
  h.agent.outbox.push({ seq, type: 'assignment.result' as never, payload });
  h.agent.sendRaw('assignment.result', payload, seq);
  await h.agent.acked(seq);
}

/** The agent sends an input record, and the engine has taken it. */
async function delivered(c: { ctl: Srv['control'] }, h: { agent: FakeAgent; jobId: string }, record: StreamRecord): Promise<void> {
  const seq = h.agent.nextSeq++;
  h.agent.outbox.push({ seq, type: 'stream.record' as never, payload: { job_id: h.jobId, record } });
  h.agent.sendRaw('stream.record', { job_id: h.jobId, record }, seq);
  await h.agent.acked(seq);
  await c.ctl.recordForwarder?.flush();
}

const left = (value: Target[]): Targets => ({ known: true, value, confidence: 1, source: 'map' });
const known = (...ids: string[]) => left(ids.map((id) => target({ id })));
const first = <T>(list: readonly T[]): T => {
  const [one] = list;
  if (one === undefined) throw new Error('empty');
  return one;
};
const state = (targets: TargetAssignments, jobId: string) => targets.shown(jobId);

describe('assignment on known targets', () => {
  it('an engine that cannot answer is shown as such and never as nothing left to try', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    expect(state(c.targets, job.jobId)).toEqual({ state: 'not_asked' });

    engine.down = true;
    expect(await ask(job)).toBeNull();
    const shown = state(c.targets, job.jobId);
    expect(shown.state).toBe('unknown');
    if (shown.state !== 'unknown') throw new Error('unreachable');
    expect(shown.unknown).toMatchObject({ known: false, reason: 'infra' });
    expect(c.ctl.store.assignments.ofJob(job.jobId)).toEqual([]);

    // The same engine, answering: nothing is left. That is another state, said by the engine itself.
    engine.down = false;
    engine.targets.set(PROJECT, left([]));
    expect(await ask(job)).toBeNull();
    expect(state(c.targets, job.jobId).state).toBe('nothing_left');

    // And away again: the earlier "nothing left" does not stand in for an answer the engine did not give.
    engine.down = true;
    expect(await ask(job)).toBeNull();
    expect(state(c.targets, job.jobId).state).toBe('unknown');
  });

  it('an engine that answers unknown by itself leaves the job unassigned with the engine’s reason', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    engine.targets.set(PROJECT, { known: false, reason: 'no_prior', detail: 'no map yet' });
    expect(await ask(job)).toBeNull();
    expect(state(c.targets, job.jobId)).toMatchObject({ state: 'unknown', unknown: { reason: 'no_prior', detail: 'no map yet' } });
    expect(c.ctl.store.assignments.ofJob(job.jobId)).toEqual([]);
  });

  it('the checker is asked with the id of the asking job', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    await ask(job);
    expect(engine.targetRequests.at(-1)).toEqual({ project_id: PROJECT, job_id: job.jobId, limit: expect.any(Number) });
  });

  it('a mission is never assigned targets: the mission decides where the agent goes, and the checker is not asked', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    engine.targets.set(PROJECT, known('tgt:1'));
    c.ctl.store.putJob({
      ...c.ctl.store.job(job.jobId),
      kind: 'mission',
      mode: { kind: 'mission', goal: 'Try to break the task list', timeout_minutes: 30, no_timeout_acknowledged: false },
    } as Job);
    expect(await ask(job)).toBeNull();
    expect(engine.targetRequests).toEqual([]);
    expect(c.ctl.store.assignments.ofJob(job.jobId)).toEqual([]);
  });

  it('a job has one open assignment: asking again gives the same one, and the checker is not asked for another', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    engine.targets.set(PROJECT, known('tgt:1', 'tgt:2'));
    const opened = await ask(job);
    expect(opened?.target.id).toBe('tgt:1');
    expect(opened?.job_id).toBe(job.jobId);
    const asked = engine.targetRequests.length;
    expect(await ask(job)).toEqual(opened);
    expect(engine.targetRequests.length).toBe(asked);
    expect(c.ctl.store.assignments.ofJob(job.jobId)).toHaveLength(1);
    expect(state(c.targets, job.jobId)).toMatchObject({ state: 'assigned', assignment: opened });
  });

  it('two requests of one job that cross while the checker answers open one assignment', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    engine.targets.set(PROJECT, known('tgt:1', 'tgt:2'));
    const [a, b] = await Promise.all([ask(job), ask(job)]);
    expect(a).not.toBeNull();
    expect(b).toEqual(a);
    expect(c.ctl.store.assignments.ofJob(job.jobId)).toHaveLength(1);
  });

  it('a target open on one job is not given to another, and a job with none free stays unassigned without "nothing left"', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    // Another job of the project holds the first target.
    const theirs = assignment('job_someoneelse1', { target: target({ id: 'tgt:1' }) });
    c.ctl.store.assignments.open(theirs, { project_id: PROJECT, run_id: c.run.id }, '2026-12-01T10:00:00.000Z');
    engine.targets.set(PROJECT, known('tgt:1'));
    expect(await ask(job)).toBeNull();
    expect(state(c.targets, job.jobId)).toMatchObject({ state: 'unassigned', targets: 1 });
    engine.targets.set(PROJECT, known('tgt:1', 'tgt:2'));
    expect((await ask(job))?.target.id).toBe('tgt:2');
  });

  it('the result is recorded as sent, the next request opens the next target, and a skipped target is not given again', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    engine.targets.set(PROJECT, known('tgt:1', 'tgt:2'));
    const one = await ask(job);
    if (!one) throw new Error('no assignment');
    const skipped: AssignmentOutcome = { type: 'skipped', reason_code: 'not_visible' };
    await report(job, one, skipped);
    expect(c.ctl.store.assignments.get(one.id)?.result).toEqual(skipped);
    // The engine still lists the skipped target: this job moves on to the other one.
    const two = await ask(job);
    expect(two?.target.id).toBe('tgt:2');
    expect(two?.id).not.toBe(one.id);
  });

  it('a job is not offered again the target it executed while the checker lists it for the same reason (W06)', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    // The engine keeps its list as it is: nobody edits it for the test.
    engine.targets.set(PROJECT, known('tgt:1', 'tgt:2'));
    const one = await ask(job);
    if (!one) throw new Error('no assignment');
    expect(one.target.id).toBe('tgt:1');
    const stream = streamOf();
    const [first0, second] = [stream.input(0), stream.input(1)];
    await report(job, one, { type: 'executed', input_ids: [inputId(first0) as InputId] });
    const two = await ask(job);
    expect(two?.target.id).toBe('tgt:2');
    if (!two) throw new Error('no assignment');
    await report(job, two, { type: 'executed', input_ids: [inputId(second) as InputId] });
    // The engine has both inputs and lists the targets as before: it could not read the acts as tries.
    await delivered(c, job, first0);
    await delivered(c, job, second);
    expect(await ask(job)).toBeNull();
    // Listed for another reason, it is another thing to do: the engine says it changed.
    engine.targets.set(PROJECT, left([target({ id: 'tgt:1', why: { type: 'changed' } })]));
    expect((await ask(job))?.target).toMatchObject({ id: 'tgt:1', why: { type: 'changed' } });
  });

  it('a target one job executed is held from the others until the engine has taken the input of that act (W06)', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine, 2);
    const a = first(c.held);
    // The other job of the run waits for an agent; what it would be offered is asked of control directly.
    const other = c.ctl.store.jobsOfRun(c.run.id).find((j) => j.id !== a.jobId);
    if (!other) throw new Error('two jobs wanted');
    const offerOther = async () => (await c.targets.next({ job_id: other.id, project_id: PROJECT, run_id: c.run.id }))?.target.id ?? null;
    engine.targets.set(PROJECT, known('tgt:1'));
    const one = await ask(a);
    if (!one) throw new Error('no assignment');
    const stream = streamOf();
    const input = stream.input(0);
    await report(a, one, { type: 'executed', input_ids: [inputId(input) as InputId] });
    // The input has not arrived yet: the engine lists the target because it has not read the act.
    expect(await offerOther()).toBeNull();
    await delivered(c, a, input);
    expect(engine.records.map((r) => r.record)).toEqual([input]);
    // The engine has the input and still lists the target: that is its answer now, and the other job gets it.
    expect(await offerOther()).toBe('tgt:1');
    // The job that executed it does not get it again for the same reason.
    expect(await ask(a)).toBeNull();
  });

  it('the offer names the screen of the target and the way there from where the job stands, and near targets come first (W05)', async () => {
    const el = (id: string) => ({ element_id: knownValue(id, 1, 'engine') });
    const engine = new FakeRecordEngine();
    // Three screens in a row: Open on A leads to B, Next on B leads to C.
    engine.maps.set(
      PROJECT,
      MapSnapshotV2.parse({
        screens: [
          { id: 'scr:a', name: 'Board', states: [{ id: 'st:a' }] },
          { id: 'scr:b', name: 'Reports', states: [{ id: 'st:b', name: 'empty' }] },
          { id: 'scr:c', name: 'Archive', states: [{ id: 'st:c' }] },
        ],
        edges: [
          { from: 'st:a', to: 'st:b', via: { kind: 'press', element: el('el:open') } },
          { from: 'st:b', to: 'st:c', via: { kind: 'press', element: el('el:next') } },
        ],
        start: knownValue('scr:a', 1, 'engine'),
      }),
    );
    const c = await running(engine);
    await c.ctl.engineMap.syncSnapshots();
    const job = first(c.held);
    const at = (id: string, screen: string, element: string, label: string) =>
      target({ id, screen_id: `scr:${screen}`, state_id: `st:${screen}`, element: el(element), label });
    // The engine lists the far ones first and keeps its list.
    engine.targets.set(
      PROJECT,
      left([
        at('tgt:restore', 'c', 'el:restore', 'Restore'),
        at('tgt:next', 'b', 'el:next', 'Next'),
        at('tgt:open', 'a', 'el:open', 'Open reports'),
      ]),
    );

    // No input yet: the job stands where the app starts, and gets what is on that screen.
    const one = await ask(job);
    expect(one).toMatchObject({
      target: { id: 'tgt:open' },
      where: { screen_name: 'Board', way: { known: true, value: [], source: 'map' } },
    });
    if (!one) throw new Error('no assignment');
    // Where the target is is said with the offer and not stored.
    expect(c.ctl.store.assignments.ofJob(job.jobId)[0]?.assignment).not.toHaveProperty('where');

    // It pressed Open: the map says that leads to B, so what is on B comes next, two edges before what is on C.
    const input = streamOf().input(0);
    await report(job, one, { type: 'executed', input_ids: [inputId(input) as InputId] });
    await delivered(c, job, input);
    const two = await ask(job);
    expect(two).toMatchObject({
      target: { id: 'tgt:next' },
      where: { screen_name: 'Reports', state_name: 'empty', way: { known: true, value: [], confidence: 1 } },
    });
    if (!two) throw new Error('no assignment');
    await report(job, two, { type: 'skipped', reason_code: 'needs_data', said: 'there is no second page' });

    // The target on C: one step away, over the control the checker called Next.
    const three = await ask(job);
    expect(three).toMatchObject({
      target: { id: 'tgt:restore' },
      where: {
        screen_name: 'Archive',
        way: {
          known: true,
          value: [
            { kind: 'press', label: 'Next', from_state_id: 'st:b', to_state_id: 'st:c', to_screen_id: 'scr:c', to_screen_name: 'Archive' },
          ],
        },
      },
    });
    // Asking again gives the same assignment, with the way from where the job stands then.
    expect(await ask(job)).toEqual(three);
  });

  it('the follow rate is counted from the results of the assignments, whatever the labels and reasons say', async () => {
    const engine = new FakeRecordEngine();
    const c = await running(engine);
    const job = first(c.held);
    expect(c.targets.followRate({ run_id: c.run.id })).toBeNull();
    // Labels that read like outcomes: no text takes part in the count.
    engine.targets.set(
      PROJECT,
      left([
        target({ id: 'tgt:1', label: 'skipped' }),
        target({ id: 'tgt:2', label: 'executed' }),
        target({ id: 'tgt:3', label: 'executed' }),
        target({ id: 'tgt:4', label: 'Save' }),
      ]),
    );
    const outcomes: AssignmentOutcome[] = [
      { type: 'executed', input_ids: [newRecordId('input')] },
      { type: 'skipped', reason_code: 'other' },
      { type: 'skipped', reason_code: 'not_visible' },
    ];
    for (const outcome of outcomes) {
      const a = await ask(job);
      if (!a) throw new Error('no assignment');
      await report(job, a, outcome);
    }
    // A fourth one is open: an assignment without a result counts for neither side.
    expect(await ask(job)).not.toBeNull();
    expect(c.targets.followRate({ run_id: c.run.id })).toBeCloseTo(1 / 3);
    expect(c.targets.followRate({ job_id: job.jobId })).toBeCloseTo(1 / 3);
    expect(c.ctl.store.assignments.counts({ run_id: c.run.id })).toMatchObject({ open: 1, executed: 1, skipped: 2 });
    // The run's metrics carry the same counts, with the skips by reason, for the run page.
    expect(c.ctl.runMetrics.compute(c.run.id, false).assignments).toEqual({
      open: 1,
      executed: 1,
      skipped: 2,
      skipped_by: { other: 1, not_visible: 1 },
      follow_rate: 1 / 3,
    });
  });
});
