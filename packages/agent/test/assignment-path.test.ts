// An agent on an engine run gets its target from the checker's targets, through one assignment path: the agent asks
// with `assignment.request`, control asks the checker of the job, opens the assignment and stores it, and the agent
// answers with `assignment.result`. A real control and the agent's own client and link; only the engine is a fake.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type InputId,
  known,
  MapSnapshotV2 as MapSnapshot,
  type MapSnapshotV2,
  newRecordId,
  RPC_METHODS,
  type Targets,
} from '@roverqa/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { controlLink } from '../src/agent.js';
import { Assignments, assignmentsOver } from '../src/host/steering.js';
import { BlobUploader } from '../src/transport/blobs.js';
import { ControlClient, type DurableControlFrame } from '../src/transport/client.js';
import { DurableOutbox } from '../src/transport/outbox.js';

/** What the test needs of control's own test helpers. Loaded by path: the agent package does not depend on control. */
interface Row {
  job_id: string;
  target_id: string;
  result: string | null;
  reason_code: string | null;
}
interface RunningControl {
  url: string;
  agentToken: string;
  apiToken: string;
  control: {
    engineMap: { syncSnapshots(): Promise<void> };
    db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } };
    store: { project(id: string): { target: object }; putProject(p: object): void };
  };
  cleanup(): Promise<void>;
}
interface FakeEngine {
  token: string;
  targets: Map<string, Targets>;
  maps: Map<string, MapSnapshotV2>;
  targetRequests: { job_id: string }[];
  fetch(url: string, init: RequestInit): Promise<Response>;
}
const helper = (name: string) => import(new URL(`../../control/test/helpers/${name}.ts`, import.meta.url).href);
const { serverControl } = (await helper('control')) as { serverControl(o: object): Promise<RunningControl> };
const { FakeRecordEngine, recordEngineConfig } = (await helper('fake-record-engine')) as {
  FakeRecordEngine: new () => FakeEngine;
  recordEngineConfig(e: FakeEngine): object;
};
const { target } = (await helper('records')) as { target(over: object): Targets extends { value: (infer T)[] } ? T : never };

const PROJECT = 'prj_taskboard';
const explorer = { persona_id: 'per_explorer', mode: { kind: 'discovery', end: { kind: 'manual' } } };

const undo: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f();
});

async function until(what: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!what()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A control on an engine run with one job, and the agent's own client holding that job. */
async function engineRun(map?: MapSnapshotV2) {
  const engine = new FakeRecordEngine();
  if (map) engine.maps.set(PROJECT, map);
  const srv = await serverControl({
    config: recordEngineConfig(engine),
    env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
    fetch: (url: string | URL | Request, init?: RequestInit) => engine.fetch(String(url), init ?? {}),
  });
  undo.push(() => srv.cleanup());
  const res = await fetch(`${srv.url}/api/v1/projects/${PROJECT}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fleet: [explorer] }),
  });
  expect(res.status).toBe(201);
  expect(((await res.json()) as { checker: string }).checker).toBe('engine');

  // The map of the run as the engine holds it now.
  await srv.control.engineMap.syncSnapshots();

  const dir = mkdtempSync(path.join(tmpdir(), 'roverqa-agent-path-'));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const outbox = new DurableOutbox(path.join(dir, 'outbox'));
  const client = new ControlClient({
    controlUrl: srv.url,
    token: srv.agentToken,
    name: 'agent-under-test',
    platform: 'linux-native',
    outbox,
    heartbeat: () => ({
      status: 'busy',
      job_id: null,
      session_id: null,
      last_step_seq: null,
      context_tokens: null,
      buffered_messages: 0,
      buffered_bytes: 0,
      vision: null,
    }),
    reconnect: null,
  });
  const jobs: string[] = [];
  client.on('durable', (f: DurableControlFrame) => {
    if (f.type === 'job.assign') jobs.push(f.payload.job.id);
  });
  await client.connect();
  undo.push(() => client.close());
  await until(() => jobs.length > 0);
  const jobId = jobs[0] as string;
  const link = controlLink(client, new BlobUploader(dir, srv.url, srv.agentToken));
  link.sendDurable('job.accepted', { job_id: jobId });
  const failures: unknown[] = [];
  const assignments = new Assignments(assignmentsOver(link, jobId), (e) => failures.push(e));
  const rows = (table: string) => srv.control.db.prepare(`SELECT * FROM ${table}`).all() as Row[];
  return { engine, srv, jobId, assignments, failures, outbox, rows };
}

const left = (...ids: string[]): Targets => ({ known: true, value: ids.map((id) => target({ id })), confidence: 1, source: 'map' });

describe('an agent on an engine run gets its target from the checker’s targets, through one assignment path', () => {
  it('the agent’s request opens an assignment on a target of the checker, and control stores it and its result', async () => {
    const c = await engineRun();
    c.engine.targets.set(PROJECT, left('tgt:save', 'tgt:export'));

    await c.assignments.take();
    expect(c.failures).toEqual([]);
    // The checker of the job was asked, and its first target is the agent's assignment.
    expect(c.engine.targetRequests.at(-1)).toMatchObject({ job_id: c.jobId });
    expect(c.assignments.view()).toMatchObject({ kind: 'assigned', status: 'new' });
    expect(c.rows('assignments')).toMatchObject([{ job_id: c.jobId, target_id: 'tgt:save', result: null }]);
    expect(c.rows('target_answers')).toHaveLength(1);

    // An act the brain made for the assignment: its inputs go back as the result, and the next target is opened.
    const made: InputId = newRecordId('input');
    const ids = c.assignments.ids(true);
    expect(ids?.assignmentId).toBe((c.rows('assignments')[0] as unknown as { id: string }).id);
    // The checker has seen the act in the records: the target is no longer left.
    c.engine.targets.set(PROJECT, left('tgt:export'));
    await c.assignments.acted(true, [made]);
    await until(() => c.outbox.pendingCount === 0);
    expect(c.rows('assignments')).toMatchObject([
      { target_id: 'tgt:save', result: 'executed' },
      { target_id: 'tgt:export', result: null },
    ]);

    // A skip is a result too, in the brain's words.
    await c.assignments.skip('the Export button is not on the screen', 'not_visible');
    await until(() => c.outbox.pendingCount === 0);
    expect(c.rows('assignments')[1]).toMatchObject({ target_id: 'tgt:export', result: 'skipped' });
    expect(c.assignments.view()).toBeNull();
  });

  it('an executed target is not offered again while the engine still lists it (W06)', async () => {
    const c = await engineRun();
    // The engine keeps its list as it is: it has not read the input of the act yet.
    c.engine.targets.set(PROJECT, left('tgt:save', 'tgt:export'));
    await c.assignments.take();
    await c.assignments.acted(true, [newRecordId('input')]);
    await until(() => c.outbox.pendingCount === 0);
    expect(c.rows('assignments')).toMatchObject([
      { target_id: 'tgt:save', result: 'executed' },
      { target_id: 'tgt:export', result: null },
    ]);
  });

  it('an act on the way that is not for the assignment leaves it open, and a skip stores the code the brain gave (W06)', async () => {
    const c = await engineRun();
    c.engine.targets.set(PROJECT, left('tgt:save'));
    await c.assignments.take();
    // A navigation act without the flag: the assignment stays open, nothing is answered.
    await c.assignments.acted(false, [newRecordId('input')]);
    await until(() => c.outbox.pendingCount === 0);
    expect(c.rows('assignments')).toMatchObject([{ target_id: 'tgt:save', result: null }]);
    expect(c.assignments.view()).toMatchObject({ kind: 'assigned' });

    await c.assignments.skip('the Save button is not on the screen', 'not_visible');
    await until(() => c.outbox.pendingCount === 0);
    expect(c.rows('assignments')).toMatchObject([{ target_id: 'tgt:save', result: 'skipped', reason_code: 'not_visible' }]);
  });

  it('an agent on screen A is offered the target on screen B with its screen and the way there (W05)', async () => {
    // Two screens. The app starts on A; the Open control of A leads to B.
    const map = MapSnapshot.parse({
      screens: [
        { id: 'scr:a', name: 'Board', states: [{ id: 'st:a' }] },
        { id: 'scr:b', name: 'Reports', states: [{ id: 'st:b', name: 'empty' }] },
      ],
      edges: [{ from: 'st:a', to: 'st:b', via: { kind: 'press', element: { element_id: known('el:open', 1, 'engine') } } }],
      start: known('scr:a', 1, 'engine'),
    });
    const c = await engineRun(map);
    const open = target({
      id: 'tgt:open',
      screen_id: 'scr:a',
      state_id: 'st:a',
      label: 'Open reports',
      element: { element_id: known('el:open', 1, 'engine') },
    });
    const onB = target({
      id: 'tgt:export',
      screen_id: 'scr:b',
      state_id: 'st:b',
      label: 'Export',
      element: { element_id: known('el:export', 1, 'engine') },
    });
    // The engine lists the far one first, and keeps its list as it is for the whole test.
    c.engine.targets.set(PROJECT, { known: true, value: [onB, open], confidence: 1, source: 'map' });

    // The job has made no input: it stands where the app starts, on A. What is on its screen comes first.
    await c.assignments.take();
    expect(c.assignments.view()).toMatchObject({ screen_id: 'scr:a', screen_name: 'Board', element: { label: 'Open reports' } });
    await c.assignments.skip('it needs a report that does not exist', 'needs_data');

    // The engine holds an untried control on B while the agent stands on A: the offer names B.
    const view = c.assignments.view();
    expect(view).toMatchObject({ kind: 'assigned', screen_id: 'scr:b', screen_name: 'Reports', element: { label: 'Export' } });
    // route_to gets a path: the map's own edge, in the words the checker has for its control.
    const way = await c.assignments.wayTo('scr:b');
    expect(way).toMatchObject({
      known: true,
      value: [{ kind: 'press', label: 'Open reports', to_screen_id: 'scr:b', to_screen_name: 'Reports' }],
    });
    // The input made for it carries the element id of the target.
    expect(c.assignments.ids(true)?.elementId).toEqual(known('el:export', 1, 'engine'));
    await c.assignments.acted(true, [newRecordId('input')]);
    await until(() => c.outbox.pendingCount === 0);
    // The engine still lists both: the executed one is not offered again, nor the skipped one.
    expect(c.rows('assignments')).toMatchObject([
      { target_id: 'tgt:open', result: 'skipped' },
      { target_id: 'tgt:export', result: 'executed' },
    ]);
    expect(c.assignments.view()).toBeNull();
  });

  it('there is no other assignment path: no steering RPC in the contract, and none named in the agent or control', () => {
    expect(Object.keys(RPC_METHODS).filter((m) => m.startsWith('steer.') || m === 'claim.renew')).toEqual([]);
    const sources = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? sources(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : [],
      );
    const packages = fileURLToPath(new URL('../..', import.meta.url));
    const naming = ['agent', 'control', 'shared', 'host']
      .flatMap((p) => sources(path.join(packages, p, 'src')))
      .filter((f) => /steer\.(assign|skip)|SteerAssign|SteerSkip/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(packages, f));
    expect(naming).toEqual([]);
  });
});
