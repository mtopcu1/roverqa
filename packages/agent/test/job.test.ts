// End to end without network: mock control (WebSocket) → job.assign → JobRunner → fake claude → tool bridge →
// session host (fake hands, mock vision) → steps/observations/usage back to control, all schema-validated.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type JobAssignment, Step } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { brainErrorDetail, forwardsToControl, JobRunner, jobDeadline } from '../src/job.js';
import { brainRepro } from '../src/repro/index.js';
import { BlobUploader } from '../src/transport/blobs.js';
import { ControlClient, type DurableControlFrame } from '../src/transport/client.js';
import { DurableOutbox } from '../src/transport/outbox.js';
import { type VisionCaller, VisionClient } from '../src/vision/client.js';
import { VISION_OUTAGE_LIMIT } from '../src/vision/outage.js';
import { assignment, FakeHands, SCREENS } from './helpers/fixtures.js';
import { MockControl, memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));

let control: MockControl;
let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision().start();
  control = await new MockControl({
    rpc: { 'screen.identify': memoryMatcher().identify, 'finding.dedupe_hint': () => ({ possible_duplicate: null }) },
  }).start();
});
afterAll(async () => {
  await control.stop();
  await vision.stop();
});

describe('job deadline', () => {
  it('comes from the mission timeout or the discovery duration', () => {
    const start = new Date('2026-11-24T10:00:00.000Z');
    expect(jobDeadline(assignment('http://x/v1', { minutes: 10 }), start)?.toISOString()).toBe('2026-11-24T10:10:00.000Z');
    expect(jobDeadline(assignment('http://x/v1', { mission: 'm', minutes: 30 }), start, 5)?.toISOString()).toBe('2026-11-24T10:05:00.000Z');
    // A cap that isn't a positive number is ignored, never an Invalid Date that disables the deadline.
    expect(jobDeadline(assignment('http://x/v1', { mission: 'm', minutes: 30 }), start, Number.NaN)?.toISOString()).toBe(
      '2026-11-24T10:30:00.000Z',
    );
    expect(jobDeadline(assignment('http://x/v1', { minutes: 10 }), start, 0)?.toISOString()).toBe('2026-11-24T10:10:00.000Z');
  });
});

describe('job runner against a mock control', () => {
  it('runs a job and reports session, observations, steps, finding, usage and status', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-'));
    const outbox = new DurableOutbox(path.join(dir, 'outbox'));
    const blobs = new BlobUploader(dir, control.url, control.token);
    const client = new ControlClient({
      controlUrl: control.url,
      token: control.token,
      name: 'agent-1',
      platform: 'linux-container',
      outbox,
      reconnect: null,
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
    });
    const link: ControlLink = {
      sendDurable: (t, p) => {
        client.sendDurable(t, p);
      },
      rpc: (m, p) => client.rpc(m, p),
      putBlob: (s, b, m) => blobs.put(s, b, m),
    };
    const assigned = new Promise<JobAssignment>((resolve) =>
      client.on('durable', (f: DurableControlFrame) => f.type === 'job.assign' && resolve(f.payload)),
    );
    await client.connect();
    control.assignJob(assignment(vision.url, { mission: 'Open the first task' }));
    // The Claude token arrives from control in memory with the job (JobAssignment.secrets).
    const a: JobAssignment = { ...(await assigned), secrets: [{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', value: 'tok-from-control-1234' }] };

    const plan = [
      { tools: [{ name: 'look' }, { name: 'act', args: { instruction: 'open the first task' } }], text: 'Opened it.' },
      {
        tools: [
          {
            name: 'report_suspect',
            args: {
              title: 'Broken',
              severity: 'S3',
              expected: 'x',
              actual: 'y',
              steps: 'z',
              symptom_check: 'Is X shown?',
              symptom_kind: 'static',
            },
          },
          { name: 'done', args: { outcome: 'completed', summary: 'Opened the first task.' } },
        ],
      },
    ];
    const hands = new FakeHands(SCREENS.list, [{ after: SCREENS.detail }]);
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0001',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => hands,
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const envBefore = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const r = await runner.run();
    expect(r).toMatchObject({ status: 'completed', sessions: 1, steps: 2, detail: 'completed: Opened the first task.' });
    // Set for the claude child only: not in the agent's own env.
    const calls = readFileSync(path.join(dir, 'invocations.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(calls.every((c: { env: Record<string, string> }) => c.env.CLAUDE_CODE_OAUTH_TOKEN === 'tok-from-control-1234')).toBe(true);
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(envBefore);
    expect(hands.closed).toBe(true);

    await control.waitFor(() => control.durable('job.status').some((f) => f.payload.status === 'completed'));
    await blobs.drain();
    expect(control.invalid).toEqual([]);
    const types = [...control.stored.values()].map((f) => f.type);
    expect(types[0]).toBe('job.accepted');
    expect(types).toEqual(
      expect.arrayContaining(['session.started', 'observation', 'step', 'finding.suspect', 'usage', 'account_limits', 'session.ended']),
    );
    const steps = control.durable('step').map((f) => Step.parse(f.payload.step));
    expect(steps.map((s) => [s.seq, s.tool])).toEqual([
      [1, 'look'],
      [2, 'act'],
    ]);
    expect(steps[1]!.brain_thought).toBe('I will call act.');
    for (const s of steps) expect(control.blobs.has(s.screenshot_after.sha256)).toBe(true);
    const usage = control.durable('usage').flatMap((f) => f.payload.records);
    expect(usage.filter((u) => u.source === 'brain')).toHaveLength(2);
    const brain = usage.filter((u) => u.source === 'brain');
    expect(brain[0]).toMatchObject({ purpose: 'brain_turn', cost_usd: 0.01, model: 'fake-sonnet' });
    // The CLI's cost is cumulative per session (0.01 then 0.02); each record carries only its part's share.
    expect(brain.map((u) => u.cost_usd)).toEqual([0.01, 0.01]);
    expect(control.durable('session.ended')[0]!.payload).toMatchObject({ end_reason: 'job_end', continuations: 1 });
    const seqs = [...control.stored.keys()].sort((x, y) => x - y);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    await client.close();
  });

  it('blocks the job with what to do next when claude is not logged in (a brain auth refusal)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-nologin-'));
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async () => ({}) as never,
      putBlob: async () => {},
    };
    // What the real CLI does without a token: a result line flagged as an error, no tool call, every turn.
    const plan = [{ resultError: 'Not logged in · Please run /login', exitCode: 1 }];
    const a = assignment(vision.url, { minutes: 5 });
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0002',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, []),
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const r = await runner.run();
    expect(r).toMatchObject({ status: 'blocked', steps: 0, infra: { service: 'brain', kind: 'auth' } });
    expect(r.detail).toContain('Claude token missing or invalid');
    expect(r.detail).toContain('Not logged in');
    expect(r.detail).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(sent.filter((f) => f.type === 'job.status').at(-1)!.payload).toMatchObject({
      status: 'blocked',
      detail: r.detail,
      infra_error: { service: 'brain', kind: 'auth' },
    });
  });
  it('fails fast, before the browser or the app reset, when the agent has no Claude CLI', async () => {
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async () => ({}) as never,
      putBlob: async () => {},
    };
    let browsers = 0;
    let resets = 0;
    const a = assignment(vision.url, { minutes: 5 });
    for (const claudeBin of ['/nonexistent/claude', 'roverqa-no-such-claude']) {
      sent.length = 0;
      const r = await new JobRunner({
        assignment: a,
        link,
        agentId: 'agt_mock0003',
        platform: 'linux-container',
        appUrl: 'http://127.0.0.1:1/',
        claudeBin,
        mcpCommand: { command: 'unused', args: [] },
        makeHands: async () => {
          browsers++;
          return new FakeHands(SCREENS.list, []);
        },
        resetApp: async () => {
          resets++;
        },
        vision: new VisionClient(a.vision.insight),
        env: { ...process.env, PATH: '/nonexistent-bin' },
      }).run();
      expect(r).toMatchObject({ status: 'failed', sessions: 0, steps: 0, brain: null });
      expect(r.detail).toMatch(/^Claude CLI not found/);
      expect(r.detail).toContain(claudeBin);
      expect(r.detail).toContain('docs/quickstart.md#add-the-claude-cli-to-the-agent-image');
      expect(r.detail).toContain('ROVERQA_CLAUDE_BIN');
      expect(sent.map((f) => f.type)).toEqual(['job.status', 'job.outcome']);
      expect(sent[0]!.payload).toMatchObject({ status: 'failed', detail: r.detail });
    }
    expect(browsers).toBe(0);
    expect(resets).toBe(0);
  });
  it("sends the brain's stderr and the job's warnings to control's log with the job id", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-stderr-'));
    const logs: { level: string; message: string; jobId: string | null }[] = [];
    const link: ControlLink = {
      sendDurable: () => {},
      rpc: async () => ({}) as never,
      putBlob: async () => {},
      sendLog: (level, message, jobId) => logs.push({ level, message, jobId }),
    };
    const plan = [{ stderr: 'Error: the MCP server exited (code 1)', resultError: 'Not logged in · Please run /login', exitCode: 1 }];
    const a = assignment(vision.url, { minutes: 5 });
    const r = await new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0004',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, []),
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    }).run();
    expect(r.status).toBe('blocked');
    expect(logs).toContainEqual({ level: 'warn', message: 'claude: Error: the MCP server exited (code 1)', jobId: a.job.id });
  });
  it("forwards control's own RPC errors and refusals to control's log", () => {
    expect(forwardsToControl('control error on memory.recall: forbidden: job is not yours')).toBe(true);
    expect(forwardsToControl('control refused blob ab12 (HTTP 413)')).toBe(true);
    expect(forwardsToControl('claude: Error: the MCP server exited (code 1)')).toBe(true);
    expect(forwardsToControl('control unreachable (memory.recall): degrading until it answers again')).toBe(false);
  });
  it('ends the job after repeated vision failures, naming the endpoint, and tells control each one', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-vision-down-'));
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const logs: { level: string; message: string; jobId: string | null }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async () => ({}) as never,
      putBlob: async () => {},
      sendLog: (level, message, jobId) => logs.push({ level, message, jobId }),
    };
    const a = assignment(vision.url, { minutes: 5 });
    const down: VisionCaller = {
      endpoint: a.vision.insight,
      call: async () => {
        throw new Error('vision endpoint 503: model is overloaded');
      },
    };
    const plan = [{ tools: Array.from({ length: 12 }, () => ({ name: 'look' })), text: 'Looked.' }];
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0003',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, []),
      vision: down,
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const r = await runner.run();
    expect(r.status).toBe('failed');
    expect(r.detail).toContain(`vision endpoint ${a.vision.insight.name} failing`);
    expect(r.detail).toContain('503');
    expect(r.detail).toContain('Settings → Health');
    const toolLogs = logs.filter((l) => l.message.startsWith('tool look failed'));
    expect(toolLogs).toHaveLength(VISION_OUTAGE_LIMIT);
    expect(toolLogs.every((l) => l.jobId === a.job.id && l.level === 'warn')).toBe(true);
    expect(sent.filter((f) => f.type === 'job.status').at(-1)!.payload).toMatchObject({ status: 'failed', detail: r.detail });
  });
  it('ends the job when vision refuses connections on the browser calls (deep-locate)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-locate-down-'));
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    const a = assignment(vision.url, { minutes: 5 });
    const working = new VisionClient(a.vision.insight);
    // Rover's own describe calls work; the endpoint refuses the connection for the browser's deep-locate.
    const flaky: VisionCaller = {
      endpoint: a.vision.insight,
      call: async (image, prompt, opts) => {
        if (prompt === 'deep-locate') throw new TypeError('fetch failed');
        return working.call(image, prompt, opts);
      },
    };
    /** The browser: every act deep-locates its target with the vision caller it was given (the raw one, if none). */
    class LocatingHands extends FakeHands {
      constructor(private readonly locator: VisionCaller) {
        super(SCREENS.list, []);
      }
      override async act(instruction: string, opts?: Parameters<FakeHands['act']>[1]) {
        await this.locator.call(SCREENS.list, 'deep-locate');
        return super.act(instruction, opts);
      }
    }
    const plan = [
      { tools: [{ name: 'look' }, ...Array.from({ length: 12 }, () => ({ name: 'act', args: { instruction: 'open the first task' } }))] },
      { text: 'Nothing more to try.' },
    ];
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0003',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async (guarded?: VisionCaller) => new LocatingHands(guarded ?? flaky),
      vision: flaky,
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const r = await runner.run();
    // A vision endpoint that refuses connections (a network failure) blocks the job: the app is not at fault.
    expect(r.status).toBe('blocked');
    expect(r.infra).toMatchObject({ service: 'vision', kind: 'network', http_status: null });
    expect(r.detail).toContain(`vision endpoint ${a.vision.insight.name} failing: fetch failed`);
  });
  it('after real steps, a brain that keeps failing says how far it got, not that it made no move', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-brain-stops-'));
    const link: ControlLink = {
      sendDurable: () => {},
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    // One part with a step, then parts that exit 1 with no output until the runner gives up.
    const plan = [{ tools: [{ name: 'look' }] }, { noResult: true, exitCode: 1, stderr: 'connection reset' }];
    const a = assignment(vision.url, { minutes: 5 });
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0006',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, []),
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const r = await runner.run();
    expect(r).toMatchObject({ status: 'failed', steps: 1 });
    expect(r.detail).toMatch(/^the brain stopped after 1 step: claude failed 3 times in a row/);
    expect(r.detail).not.toMatch(/made no move/);
  });

  it('blocks the job when Claude hits its usage limit mid-job (a brain budget refusal), instead of reporting a clean run', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-usage-limit-'));
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    const plan = [{ tools: [{ name: 'look' }] }, { resultError: 'Claude AI usage limit reached|1796097600' }];
    const a = assignment(vision.url, { minutes: 5 });
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0005',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, []),
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const r = await runner.run();
    expect(r).toMatchObject({ status: 'blocked', steps: 1 });
    // The reset time the CLI gave becomes the refusal's retry_at.
    expect(r.infra).toMatchObject({ service: 'brain', kind: 'budget', retry_at: new Date(1796097600 * 1000).toISOString() });
    expect(r.detail).toMatch(/^Claude usage limit reached/);
    expect(sent.filter((f) => f.type === 'job.status').at(-1)!.payload).toMatchObject({
      status: 'blocked',
      infra_error: { kind: 'budget' },
    });
  });

  it('records the brain usage of a part that is stopped before it sends a result', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-stopped-'));
    const sent: { type: string; payload: unknown }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload });
      },
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    // Two assistant messages (look, act), then the part hangs: no result line, like a part killed at the deadline.
    const plan = [{ tools: [{ name: 'look' }, { name: 'act', args: { instruction: 'open the first task' } }], hang: true }];
    const a = assignment(vision.url, { minutes: 5 });
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0003',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, [{ after: SCREENS.detail }]),
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const done = runner.run();
    // The fake CLI writes its rate-limit line after both assistant messages, right before it hangs. Stream lines are
    // handled in order, so once its account_limits frame is out, the runner has counted both messages' usage.
    // Stopping earlier (e.g. on the act's step) raced the second message under load.
    const t0 = Date.now();
    while (!sent.some((f) => f.type === 'account_limits')) {
      if (Date.now() - t0 > 15_000) throw new Error('the fake CLI never reached its hang (no account_limits frame)');
      await new Promise((r) => setTimeout(r, 20));
    }
    runner.stop(100);
    await done;
    const brain = sent
      .filter((f) => f.type === 'usage')
      .flatMap((f) => (f.payload as { records: { source: string }[] }).records)
      .filter((u) => u.source === 'brain');
    // Before: nothing (only a result recorded usage). Now: one record per cut-off part, with its two messages' usage
    // and no cost (the CLI reports cost only in the result).
    const parts = Number(readFileSync(path.join(dir, 'count'), 'utf8'));
    expect(parts).toBeGreaterThan(0);
    expect(brain).toHaveLength(parts);
    for (const u of brain)
      expect(u).toMatchObject({
        purpose: 'brain_turn',
        model: 'fake-sonnet',
        input_tokens: 10,
        output_tokens: 80,
        cache_read_tokens: 2000,
        cache_write_tokens: 200,
        cost_usd: null,
      });
  }, 30_000);
});

describe('job stop with a browser that never closes', () => {
  let vision2: MockVision;
  beforeAll(async () => {
    vision2 = await new MockVision().start();
  });
  afterAll(async () => {
    await vision2.stop();
  });

  it('still sends a terminal status soon after the stop grace', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'job-hungclose-'));
    const sent: { type: string; payload: { status?: string } }[] = [];
    const logs: string[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string } });
      },
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    class StuckHands extends FakeHands {
      override close(): Promise<void> {
        return new Promise(() => {});
      }
    }
    const plan = [{ tools: [{ name: 'look' }], hang: true }];
    const base = assignment(vision2.url, { minutes: 5 });
    const a = { ...base, timeouts: { ...base.timeouts, stop_grace_ms: 200 } };
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0005',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new StuckHands(SCREENS.list, []),
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
      closeTimeoutMs: 300,
      log: (m) => logs.push(m),
    });
    const done = runner.run();
    const t0 = Date.now();
    while (!sent.some((f) => f.type === 'step') && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
    runner.stop(100);
    const stoppedAt = Date.now();
    const r = await done;
    expect(r.status).toBe('cancelled');
    expect(Date.now() - stoppedAt).toBeLessThan(3000);
    expect(sent.filter((f) => f.type === 'job.status').at(-1)).toMatchObject({ payload: { status: 'cancelled' } });
    expect(logs.join('\n')).toMatch(/browser did not close within 0\.3 s/);
  }, 20_000);
});

describe('job setup failures', () => {
  it('fail the job with a reason when the work dir cannot be made', async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'job-setup-')), 'not-a-dir');
    writeFileSync(file, '');
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async () => ({}) as never,
      putBlob: async () => {},
    };
    const a = {
      ...assignment('http://127.0.0.1:1/', { minutes: 5 }),
      secrets: [{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', value: 'tok-setup-5678' }],
    };
    const runner = new JobRunner({
      assignment: a,
      link,
      agentId: 'agt_mock0004',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(SCREENS.list, []),
      vision: new VisionClient(a.vision.insight),
      workDir: file,
    });
    const r = await runner.run();
    expect(r).toMatchObject({ status: 'failed', sessions: 0, steps: 0 });
    expect(r.detail).toMatch(/^job setup failed: ENOTDIR/);
    expect(sent.at(-2)).toEqual({ type: 'job.status', payload: { job_id: a.job.id, status: 'failed', detail: r.detail } });
  });
});

describe('brainErrorDetail', () => {
  it('points auth errors at the Claude token secret and keeps other errors as they are', () => {
    expect(brainErrorDetail('Invalid API key · Please run /login')).toMatch(/^Claude token missing or invalid .*claude setup-token/);
    expect(brainErrorDetail('API Error: 500 internal')).toBe('the brain made no move (claude said: "API Error: 500 internal")');
  });

  it('after real steps, says how many before the brain stopped', () => {
    expect(brainErrorDetail('API Error: 500 internal', 12)).toBe(
      'the brain stopped after 12 steps: claude failed 3 times in a row (claude said: "API Error: 500 internal")',
    );
    // Token and limit errors read the same however far the job got.
    expect(brainErrorDetail('Invalid API key · Please run /login', 4)).toMatch(/^Claude token missing or invalid/);
  });

  it('names a usage limit and a rate limit, so a cut-short job never reads as a clean run', () => {
    expect(brainErrorDetail('Claude AI usage limit reached|1796097600')).toMatch(/^Claude usage limit reached \(resets 2026-/);
    expect(brainErrorDetail('API Error: 429 rate_limit_error')).toMatch(/^Claude rate limit or overload/);
    expect(brainErrorDetail('API Error: 529 overloaded_error')).toMatch(/^Claude rate limit or overload/);
  });
});

describe('brain-guided repro attempt', () => {
  const plan = { title: 'Bug', reported_steps: 'open the first task', expected: 'x', actual: 'y' } as never;

  async function attempt(outcome: 'completed' | 'gave_up' | 'blocked') {
    const dir = mkdtempSync(path.join(tmpdir(), `brain-repro-${outcome}-`));
    const link: ControlLink = {
      sendDurable: () => {},
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    const steps = [{ tools: [{ name: 'done', args: { outcome, summary: `brain says ${outcome}` } }] }];
    const a = assignment(vision.url, { minutes: 5 });
    const hands = new FakeHands(SCREENS.list, []);
    const brain = brainRepro(
      {
        assignment: a,
        link,
        agentId: 'agt_mock0004',
        platform: 'linux-container',
        appUrl: 'http://127.0.0.1:1/',
        claudeBin: FAKE_CLAUDE,
        mcpCommand: { command: 'unused', args: [] },
        makeHands: async () => hands,
        vision: new VisionClient(a.vision.insight),
        env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(steps) },
      },
      () => false,
    );
    return brain.run(hands, plan);
  }

  it('counts only a brain that says it reached the trigger', async () => {
    expect((await attempt('completed')).ok).toBe(true);
  });

  it('a brain that gave up or was blocked never reached the symptom: its screen is not judged', async () => {
    expect((await attempt('gave_up')).ok).toBe(false);
    expect((await attempt('blocked')).ok).toBe(false);
  });
});

describe('job secrets after a hard stop', () => {
  it('a job keeps its own secret values when an earlier job lets go of its secrets late', async () => {
    const link: ControlLink = {
      sendDurable: () => {},
      rpc: async (m) => (m === 'screen.identify' ? memoryMatcher().identify({} as never) : { possible_duplicate: null }) as never,
      putBlob: async () => {},
    };
    const deps = (a: JobAssignment, dir: string, plan: unknown[]) => ({
      assignment: a,
      link,
      agentId: 'agt_mock0005',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: FAKE_CLAUDE,
      mcpCommand: { command: 'unused', args: [] },
      vision: new VisionClient(a.vision.insight),
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: '', FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    });
    const withToken = (token: string): JobAssignment => ({
      ...assignment(vision.url, { mission: 'Open the first task', minutes: 5 }),
      secrets: [{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', value: token }],
    });

    // Job A: a repro job's brain attempt whose claude hangs (a stuck brain call), still running when job C starts.
    const dirA = mkdtempSync(path.join(tmpdir(), 'secrets-a-'));
    const handsA = new FakeHands(SCREENS.list, []);
    let innerA: JobRunner | null = null;
    const attemptA = brainRepro(
      { ...deps(withToken('tok-job-A'), dirA, [{ hang: true }]), makeHands: async () => handsA },
      () => false,
      (r) => {
        innerA = r;
        return () => {};
      },
    ).run(handsA, { title: 'Bug', reported_steps: 's', expected: 'x', actual: 'y' } as never);
    await waitUntil(() => existsSync(path.join(dirA, 'invocations.jsonl')));

    // Job C starts; its browser opens only after job A's hung attempt has finally let go.
    const dirC = mkdtempSync(path.join(tmpdir(), 'secrets-c-'));
    let openBrowser = () => {};
    const browserOpen = new Promise<void>((r) => {
      openBrowser = r;
    });
    let asked = false;
    const handsC = new FakeHands(SCREENS.list, []);
    const jobC = new JobRunner({
      ...deps(withToken('tok-job-C'), dirC, [{ tools: [{ name: 'done', args: { outcome: 'completed', summary: 'ok' } }] }]),
      makeHands: async () => {
        asked = true;
        await browserOpen;
        return handsC;
      },
      resetApp: async () => {},
    });
    const runC = jobC.run();
    await waitUntil(() => asked);
    innerA!.stop(50);
    await attemptA;
    openBrowser();
    expect((await runC).status).toBe('completed');

    const tokens = readFileSync(path.join(dirC, 'invocations.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => (JSON.parse(l) as { env: Record<string, string> }).env.CLAUDE_CODE_OAUTH_TOKEN);
    expect(tokens).toEqual(['tok-job-C']);
  }, 20_000);
});

async function waitUntil(ok: () => boolean, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}
