import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrainConfig } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSystemPrompt } from '../src/brain/prompt.js';
import { BrainRunner, claudeArgs, claudeEnv } from '../src/brain/runner.js';
import { type StreamEvent, StreamParser } from '../src/brain/stream.js';
import { SessionHost } from '../src/host/session.js';
import { startToolBridge, type ToolBridge } from '../src/mcp/bridge.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));

describe('stream-json parser', () => {
  it('parses init, text, tool use, per-message usage (once per id), result and rate limits', () => {
    const p = new StreamParser();
    const msg = {
      type: 'assistant',
      message: {
        id: 'm1',
        model: 'claude-x',
        content: [
          { type: 'text', text: 'Hi' },
          { type: 'tool_use', name: 'mcp__rover__look' },
        ],
        usage: { input_tokens: 2, cache_creation_input_tokens: 2181, cache_read_input_tokens: 649, output_tokens: 4 },
      },
    };
    const lines = [
      { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-x' },
      msg,
      msg,
      { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.08, resetsAt: 1796097600 } } } },
      {
        type: 'result',
        subtype: 'success',
        duration_ms: 617,
        session_id: 's1',
        total_cost_usd: 0.0004,
        usage: { input_tokens: 2, output_tokens: 5 },
        modelUsage: { 'claude-x': {} },
      },
    ];
    const text = lines.map((l) => JSON.stringify(l)).join('\n');
    const events = [...p.push(text.slice(0, 50)), ...p.push(text.slice(50)), ...p.flush()];
    const kinds = events.map((e) => e.kind);
    expect(kinds).toEqual(['init', 'text', 'tool_use', 'message_usage', 'text', 'tool_use', 'rate_limit', 'result']);
    const usage = events.find((e) => e.kind === 'message_usage') as Extract<StreamEvent, { kind: 'message_usage' }>;
    expect(usage.context).toBe(2 + 2181 + 649 + 4);
    expect(events.find((e) => e.kind === 'rate_limit')).toMatchObject({
      sevenDayPct: 8,
      fiveHourPct: null,
      sevenDayResetsAt: '2026-12-01T04:00:00.000Z',
    });
    expect(events.at(-1)).toMatchObject({ kind: 'result', costUsd: 0.0004, model: 'claude-x', durationMs: 617 });
  });
});

describe('claude invocation', () => {
  it('runs headless with only Rover tools, strict MCP config and memory off', () => {
    const args = claudeArgs(
      { model: 'sonnet', mcpConfigPath: '/tmp/mcp.json', allowedTools: ['mcp__rover__look'], systemPrompt: 'P' },
      'abc',
    );
    expect(args.slice(0, 1)).toEqual(['-p']);
    expect(args).toEqual(expect.arrayContaining(['--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--resume', 'abc']));
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__rover__look');
    expect(claudeEnv({}).CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  });

  it('builds a text-only system prompt from persona + briefing', () => {
    const a = assignment('http://127.0.0.1:1/v1', { mission: 'Break the filter' });
    const p = buildSystemPrompt(a.persona, a.briefing, new Date('2026-11-24T11:00:00.000Z'));
    expect(p).toContain('curious first-time user');
    expect(p).toContain('Mission: Break the filter');
    expect(p).toContain('{{cred:demo-user}}');
    expect(p).not.toContain('s3cret-pass');
  });
  it('lists persona behaviour hints as habits', () => {
    const a = assignment('http://127.0.0.1:1/v1');
    const p = buildSystemPrompt({ ...a.persona, hints: ['Double-clicks buttons', 'Presses Escape'] }, a.briefing, null);
    expect(p).toContain('Your habits:\n- Double-clicks buttons\n- Presses Escape');
    expect(buildSystemPrompt({ ...a.persona, hints: [] }, a.briefing, null)).not.toContain('Your habits');
  });
});

describe('continuation loop (fake claude binary)', () => {
  let vision: MockVision;
  let bridge: ToolBridge;
  let host: SessionHost;
  beforeAll(async () => {
    vision = await new MockVision().start();
    bridge = await startToolBridge(() => host);
  });
  afterAll(async () => {
    await bridge.close();
    await vision.stop();
  });

  function setup(plan: unknown[], over: { cutoff?: number; deadline?: Date | null; maxIdle?: number } = {}) {
    host = new SessionHost(
      sessionContext(),
      new FakeHands(SCREENS.list, [{ after: SCREENS.detail }, { after: SCREENS.dialog }, { after: SCREENS.list }]),
      new VisionClient(visionEndpoint(vision.url)),
      new FakeLink({ 'screen.identify': memoryMatcher().identify }),
      async () => {},
    );
    const dir = mkdtempSync(path.join(tmpdir(), 'fake-claude-'));
    const mcp = path.join(dir, 'mcp.json');
    writeFileSync(
      mcp,
      JSON.stringify({
        mcpServers: { rover: { command: 'x', args: [], env: { ROVERQA_BRIDGE_URL: bridge.url, ROVERQA_BRIDGE_TOKEN: bridge.token } } },
      }),
    );
    const events: StreamEvent[] = [];
    const h = host;
    const runner = new BrainRunner({
      claudeBin: FAKE_CLAUDE,
      model: 'sonnet',
      systemPrompt: 'persona',
      firstPrompt: 'Begin.',
      continuation: { ...BrainConfig.parse({}).continuation, max_idle_continuations: over.maxIdle ?? 3 },
      cutoffTokens: over.cutoff ?? 170_000,
      mcpConfigPath: mcp,
      allowedTools: ['mcp__rover__look'],
      cwd: dir,
      env: claudeEnv(process.env, { FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) }),
      deadline: over.deadline ?? null,
      isDone: () => h.doneResult !== null,
      isStopped: () => h.stopping,
      onEvent: (e) => {
        events.push(e);
        if (e.kind === 'text') h.setBrainThought(e.text);
      },
    });
    const invocations = () =>
      readFileSync(path.join(dir, 'invocations.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { args: string[]; stdin: string; env: Record<string, string> });
    return { runner, events, invocations, host: h };
  }

  it('resumes the same session after each early end of turn until done()', async () => {
    const {
      runner,
      invocations,
      host: h,
    } = setup([
      { tools: [{ name: 'look' }, { name: 'act', args: { instruction: 'click Tasks' } }], text: 'I explored a bit.' },
      { tools: [{ name: 'act', args: { instruction: 'open first task' } }] },
      { tools: [{ name: 'done', args: { outcome: 'completed', summary: 'finished' } }] },
    ]);
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'done', parts: 3, continuations: 2, toolCalls: 4, claudeSessionId: 'sess-1' });
    const inv = invocations();
    expect(inv.map((i) => (i.args.includes('--resume') ? i.args[i.args.indexOf('--resume') + 1] : null))).toEqual([
      null,
      'sess-1',
      'sess-1',
    ]);
    expect(inv[0]!.stdin).toBe('Begin.');
    expect(inv[1]!.stdin).toMatch(/^Continue\./);
    expect(inv[0]!.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(h.lastStepSeq).toBe(3);
    expect(h.doneResult).toEqual({ outcome: 'completed', summary: 'finished' });
  });

  it('stops after too many continuations without a tool call', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }] }, { text: 'I am done exploring.' }], { maxIdle: 2 });
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'idle', parts: 3, lastText: 'I am done exploring.' });
  });

  it('keeps the error of turns that end in an error result (no tool calls, no usage)', async () => {
    const { runner } = setup([{ resultError: 'API Error: 429 rate limited' }, { resultError: 'API Error: 429 rate limited' }], {
      maxIdle: 2,
    });
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'idle', toolCalls: 0, error: 'API Error: 429 rate limited' });
  });

  it('hands over at the context cutoff', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }], context: 180_000 }], { cutoff: 170_000 });
    const r = await runner.run();
    expect(r.endReason).toBe('context_cutoff');
    expect(r.peakContextTokens).toBeGreaterThanOrEqual(180_000);
  });

  it('ends at the deadline even while claude is mid-turn', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }], hang: true }], { deadline: new Date(Date.now() + 1500) });
    const r = await runner.run();
    expect(r.endReason).toBe('timeout');
  });

  it('gives up after repeated failures to start', async () => {
    const { runner } = setup([{ exitCode: 1 }]);
    // exitCode 1 still prints a result line in the fake, so use a missing binary instead.
    (runner as unknown as { o: { claudeBin: string } }).o.claudeBin = '/nonexistent/claude';
    const r = await runner.run();
    expect(r.endReason).toBe('error');
    expect(r.parts).toBe(3);
  });
});
