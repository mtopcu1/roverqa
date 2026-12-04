// The agent's own check of its app at job start reaches control, and the checker hears it. A real job runner with the
// real reach (a request to the app's URL) against a small page this test serves, the agent's own client and link,
// and a real control on an engine run; only the brain, the hands and the engine are fakes. Class covered: after a
// healthy job start, control holds the agent's `reachable` and `start_screen` checks for the job's app, the job row
// names the instance it holds (when the project hands instances out), and every record forwarded to the checker
// carries a known health under the instance name the record itself uses, never "nobody checked".
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppHealth, type IngestRecord } from '@roverqa/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { controlLink } from '../src/agent.js';
import { defaultReachApp } from '../src/app-reach.js';
import { JobRunner } from '../src/job.js';
import { BlobUploader } from '../src/transport/blobs.js';
import { ControlClient, type DurableControlFrame } from '../src/transport/client.js';
import { DurableOutbox } from '../src/transport/outbox.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';

/** What the test needs of control's own test helpers. Loaded by path: the agent package does not depend on control. */
interface HealthRow {
  app_instance: string;
  check_kind: string;
  result: string;
  reporter: string;
  health_json: string;
}
interface RunningControl {
  url: string;
  agentToken: string;
  apiToken: string;
  control: {
    db: { prepare(sql: string): { all(...args: unknown[]): unknown[] } };
    store: {
      job(id: string): { status: string; app_instance: { id: string; url: string } | null };
      project(id: string): { target: { ready: object } };
      putProject(p: object): void;
    };
    recordForwarder: { flush(): Promise<{ waiting: number; stopped: string | null }> };
  };
  cleanup(): Promise<void>;
}
interface FakeEngine {
  token: string;
  records: IngestRecord[];
  fetch(url: string, init: RequestInit): Promise<Response>;
}
const helper = (name: string) => import(new URL(`../../control/test/helpers/${name}.ts`, import.meta.url).href);
const { serverControl, appPerAgent } = (await helper('control')) as {
  serverControl(o: object): Promise<RunningControl>;
  appPerAgent(ctl: object): void;
};
const { FakeRecordEngine, recordEngineConfig } = (await helper('fake-record-engine')) as {
  FakeRecordEngine: new () => FakeEngine;
  recordEngineConfig(e: FakeEngine): object;
};

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));
const PROJECT = 'prj_taskboard';
const MISSION = { persona_id: 'per_explorer', mode: { kind: 'mission', goal: 'Open the first task', timeout_minutes: 5 } };
/** One look, one input the job records, and done. */
const PLAN = [
  {
    tools: [
      { name: 'look' },
      { name: 'scroll', args: { direction: 'down' } },
      { name: 'done', args: { outcome: 'completed', summary: 'Opened the first task.' } },
    ],
  },
];

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision().start();
});
afterAll(() => vision.stop());

const undo: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of undo.splice(0).reverse()) await f();
});

async function until(what: () => boolean, ms = 10_000): Promise<void> {
  const t0 = Date.now();
  while (!what()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The app under test: one page that answers, served by this test. */
async function servePage(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><title>Taskboard</title><h1>Tasks</h1>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  undo.push(() => new Promise<void>((r) => server.close(() => r())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

/**
 * The two ways a job gets its app: every agent runs its own (the job names it by the URL the agent reaches it at),
 * or the project's app at a URL (the job holds its one instance, and names it by the instance's id).
 */
const APPS = [
  // The job holds no instance (null on its row): its checks are kept for the job alone.
  { app: 'its own app', instance: false, key: (jobId: string) => `job:${jobId}` },
  // The job holds the project's one instance, `default`, named on its row.
  { app: "the project's app at a URL", instance: true, key: () => `instance:${PROJECT}:default` },
] as const;

/** A control on an engine run with one mission job, and the agent's own client holding that job. */
async function engineRun(appUrl: string, instance: boolean) {
  const engine = new FakeRecordEngine();
  const srv = await serverControl({
    config: recordEngineConfig(engine),
    env: { ROVERQA_TEST_ENGINE_TOKEN: engine.token },
    fetch: (url: string | URL | Request, init?: RequestInit) => engine.fetch(String(url), init ?? {}),
  });
  undo.push(() => srv.cleanup());
  if (instance) {
    const p = srv.control.store.project(PROJECT);
    srv.control.store.putProject({ ...p, target: { ...p.target, ready: { kind: 'url', url: appUrl } } });
  } else appPerAgent(srv.control);
  const res = await fetch(`${srv.url}/api/v1/projects/${PROJECT}/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${srv.apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ fleet: [MISSION] }),
  });
  expect(res.status).toBe(201);
  expect(((await res.json()) as { checker: string }).checker).toBe('engine');

  const dir = mkdtempSync(path.join(tmpdir(), 'roverqa-agent-health-'));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  const outbox = new DurableOutbox(path.join(dir, 'outbox'));
  const client = new ControlClient({
    controlUrl: srv.url,
    token: srv.agentToken,
    name: 'agent-under-test',
    platform: 'linux-container',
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
  const assigns: DurableControlFrame[] = [];
  let agentId = '';
  client.on('welcome', (w: { agent_id: string }) => {
    agentId = w.agent_id;
  });
  client.on('durable', (f: DurableControlFrame) => {
    if (f.type === 'job.assign') assigns.push(f);
  });
  await client.connect();
  undo.push(() => client.close());
  await until(() => assigns.length > 0);
  const assign = assigns[0];
  if (assign?.type !== 'job.assign') throw new Error('no job was assigned');
  const link = controlLink(client, new BlobUploader(dir, srv.url, srv.agentToken));
  return { engine, srv, assignment: assign.payload, agentId, link, outbox, dir };
}

describe('the agent’s check of its app at job start reaches control and the checker', () => {
  it.each(APPS)(
    'class: after a healthy start on $app, control holds the agent’s reachable and start screen checks, and the records go to the checker with a known health',
    async (mode) => {
      const appUrl = await servePage();
      const c = await engineRun(appUrl, mode.instance);
      const a = c.assignment;
      expect(a.app?.url ?? null).toBe(mode.instance ? appUrl : null);
      const runner = new JobRunner({
        assignment: a,
        link: c.link,
        agentId: c.agentId,
        platform: 'linux-container',
        appUrl,
        reachApp: defaultReachApp,
        claudeBin: FAKE_CLAUDE,
        mcpCommand: { command: 'unused', args: [] },
        makeHands: async () => new FakeHands(SCREENS.list, []),
        vision: new VisionClient(visionEndpoint(vision.url)),
        env: { ...process.env, FAKE_CLAUDE_DIR: c.dir, FAKE_CLAUDE_PLAN: JSON.stringify(PLAN) },
      });
      const result = await runner.run();
      expect(result.status).toBe('completed');
      await c.link.settled();
      await until(() => c.outbox.pendingCount === 0);
      await until(() => c.srv.control.store.job(a.job.id).status === 'completed');
      // The job row names the instance the job ran on, when the project hands instances out.
      expect(c.srv.control.store.job(a.job.id).app_instance ?? null).toEqual(mode.instance ? { id: 'default', url: appUrl } : null);

      // Both checks of the agent are kept for the job's app, as sent: the app answered, and its start screen showed something.
      const rows = c.srv.control.db.prepare('SELECT * FROM app_instance_health ORDER BY check_kind').all() as HealthRow[];
      expect(rows.map((r) => [r.check_kind, r.result, r.reporter])).toEqual([
        ['reachable', 'healthy', 'agent'],
        ['start_screen', 'healthy', 'agent'],
      ]);
      // Kept under the key of the job's app, with the check as the agent sent it.
      expect(new Set(rows.map((r) => r.app_instance))).toEqual(new Set([mode.key(a.job.id)]));
      for (const r of rows)
        expect(AppHealth.parse(JSON.parse(r.health_json))).toMatchObject({ reporter: 'agent', result: { known: true } });

      // What the job recorded reached the checker, every record with a health somebody measured.
      for (let i = 0; i < 20 && (await c.srv.control.recordForwarder.flush()).waiting > 0; i++);
      const sent = c.engine.records.filter((r) => r.job_id === a.job.id);
      expect(sent.length).toBeGreaterThan(0);
      for (const r of sent) expect(r.app_health).toMatchObject({ reporter: 'agent', result: { known: true, value: 'healthy' } });
      // The health is of the instance the record names: the join the checker makes holds.
      const inputs = sent.flatMap((r) =>
        r.record.type === 'input' ? [{ named: r.record.input.environment.app_instance, health: r.app_health }] : [],
      );
      expect(inputs.length).toBeGreaterThan(0);
      for (const i of inputs) {
        expect(i.named).toBe(mode.instance ? 'default' : appUrl);
        expect(i.health.app_instance).toBe(i.named);
      }
    },
  );
});
