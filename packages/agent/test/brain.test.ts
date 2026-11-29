import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrainConfig, presetPersonas } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claudeArgs, claudeEnv } from '../src/brain/claude.js';
import { buildSystemPrompt } from '../src/brain/prompt.js';
import { compactBrief, LEADS_PROMPT, ResetPolicy } from '../src/brain/reset.js';
import { BrainRunner, type BrainRunnerOptions } from '../src/brain/runner.js';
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
    const args = claudeArgs({
      model: 'sonnet',
      mcpConfigPath: '/tmp/mcp.json',
      allowedTools: ['mcp__rover__look'],
      systemPrompt: 'P',
      resumeId: 'abc',
    });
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
  it('passes the habits of every preset persona unchanged, and never its tagline', () => {
    const a = assignment('http://127.0.0.1:1/v1');
    for (const persona of presetPersonas()) {
      const p = buildSystemPrompt(persona, a.briefing, null);
      expect(p).toContain(`Your habits:\n${persona.hints.map((h) => `- ${h}`).join('\n')}`);
      expect(p).not.toContain(persona.tagline);
    }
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

  function setup(
    plan: unknown[],
    over: {
      cutoff?: number;
      deadline?: Date | null;
      maxIdle?: number;
      reset?: BrainRunnerOptions['contextReset'];
      extra?: Partial<BrainRunnerOptions>;
    } = {},
  ) {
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
      retryDelayMs: 0,
      isDone: () => h.doneResult !== null,
      isStopped: () => h.stopping,
      ...(over.reset ? { contextReset: over.reset } : {}),
      ...over.extra,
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

  it('opt-in context reset: asks for the open leads, then starts a fresh session with the compact brief', async () => {
    let resets = 0;
    let asked = 0;
    const { runner, invocations } = setup(
      [
        { tools: [{ name: 'look' }, { name: 'act', args: { instruction: 'click Tasks' } }] },
        { text: 'Lead: the list counter looked one too high after Archive. Question: does Undo restore it?' },
        { tools: [{ name: 'done', args: { outcome: 'completed', summary: 'finished' } }] },
      ],
      {
        reset: {
          shouldReset: () => asked++ === 0,
          leadsPrompt: LEADS_PROMPT,
          brief: (leads) => compactBrief(host.journal(), leads),
          onReset: () => resets++,
        },
      },
    );
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'done', parts: 3 });
    expect(resets).toBe(1);
    const inv = invocations();
    const resumed = inv.map((i) => (i.args.includes('--resume') ? i.args[i.args.indexOf('--resume') + 1] : null));
    expect(resumed).toEqual([null, 'sess-1', null]);
    expect(inv[1]!.stdin).toBe(LEADS_PROMPT);
    expect(inv[2]!.stdin).toMatch(/^Context reset: you are continuing the same exploration session/);
    expect(inv[2]!.stdin).toContain('Lead: the list counter looked one too high after Archive. Question: does Undo restore it?');
    expect(inv[2]!.stdin).toMatch(/Steps so far: 2\./);
    expect(inv[2]!.stdin).toMatch(/#2 act "click Tasks"/);
    // The system prompt (persona, rules, briefing) is passed again to the fresh session.
    expect(inv[2]!.args[inv[2]!.args.indexOf('--system-prompt') + 1]).toBe('persona');
  });

  it('stops after too many continuations without a tool call', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }] }, { text: 'I am done exploring.' }], { maxIdle: 2 });
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'idle', parts: 3, lastText: 'I am done exploring.' });
  });

  it('keeps the error of turns that end in an error result (no tool calls, no usage)', async () => {
    const { runner } = setup([{ resultError: 'API Error: 500 internal' }, { resultError: 'API Error: 500 internal' }], { maxIdle: 2 });
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'idle', toolCalls: 0, error: 'API Error: 500 internal' });
  });

  it('a usage limit mid-job ends the brain with an error at once, not as an idle finish', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }] }, { resultError: 'Claude AI usage limit reached|1796097600' }]);
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'error', parts: 2, toolCalls: 1 });
    expect(r.error).toMatch(/usage limit/);
  });

  it('a rate limit or overload is retried after a pause, then ends with an error, never as idle', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }] }, { resultError: 'API Error: 429 rate_limit_error' }], { maxIdle: 1 });
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'error', parts: 4, error: 'API Error: 429 rate_limit_error' });
  });

  it('a rate limit that clears lets the brain carry on', async () => {
    const { runner } = setup([
      { tools: [{ name: 'look' }] },
      { resultError: 'API Error: 529 overloaded_error' },
      { tools: [{ name: 'done', args: { outcome: 'completed', summary: 'ok' } }] },
    ]);
    const r = await runner.run();
    expect(r).toMatchObject({ endReason: 'done', parts: 3 });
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

  it('kills a part that ignores SIGTERM at the deadline', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }], hang: true, ignoreTerm: true }], {
      deadline: new Date(Date.now() + 1000),
      extra: { killGraceMs: 300 },
    });
    const t0 = Date.now();
    const r = await runner.run();
    expect(r.endReason).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 10_000);

  it('kills a part that ignores SIGTERM after a stop', async () => {
    const { runner } = setup([{ tools: [{ name: 'look' }], hang: true, ignoreTerm: true }], { extra: { killGraceMs: 300 } });
    const done = runner.run();
    await new Promise((r) => setTimeout(r, 1000));
    runner.kill();
    const t0 = Date.now();
    expect((await done).endReason).toBe('stopped');
    expect(Date.now() - t0).toBeLessThan(3000);
  }, 10_000);

  it('stops a part that sends nothing for too long, and counts it as a failure', async () => {
    const { runner } = setup([{ hang: true }], { extra: { idleTimeoutMs: 300 } });
    const r = await runner.run();
    expect(r.endReason).toBe('error');
    expect(r.parts).toBe(3);
    expect(r.error).toMatch(/claude sent nothing for 0\.3 s/);
  }, 15_000);

  it('gives up after repeated failures to start', async () => {
    const { runner } = setup([{ exitCode: 1 }]);
    // exitCode 1 still prints a result line in the fake, so use a missing binary instead.
    (runner as unknown as { o: { claudeBin: string } }).o.claudeBin = '/nonexistent/claude';
    const r = await runner.run();
    expect(r.endReason).toBe('error');
    expect(r.parts).toBe(3);
  });
});

describe('context reset policy and brief', () => {
  const cfg = (over: object = {}) => ({ enabled: true, after_steps: 3, at_area_change: true, ...over });

  it('resets only after enough steps AND an area change', () => {
    const p = new ResetPolicy(cfg());
    expect(p.shouldReset(1, 'Tasks')).toBe(false);
    expect(p.shouldReset(2, 'Projects')).toBe(false); // area changed, too few steps
    expect(p.shouldReset(5, 'Projects')).toBe(false); // enough steps, same area
    expect(p.shouldReset(6, 'Settings')).toBe(true);
    expect(p.shouldReset(7, 'Tasks')).toBe(false); // counted from the reset
    expect(p.shouldReset(9, 'Projects')).toBe(true);
  });

  it('without at_area_change, after_steps alone decides; disabled never resets', () => {
    const p = new ResetPolicy(cfg({ at_area_change: false }));
    expect(p.shouldReset(3, 'Tasks')).toBe(true);
    expect(p.shouldReset(5, 'Tasks')).toBe(false);
    expect(new ResetPolicy(cfg({ enabled: false })).shouldReset(100, 'X')).toBe(false);
    expect(BrainConfig.parse({}).context_reset.enabled).toBe(false);
  });

  it('the brief carries the journal and the full notes', () => {
    const notes = `1. ${'lead '.repeat(400)}\n2. open question`;
    const b = compactBrief(
      {
        steps: 31,
        screen: 'Settings › form',
        area: 'Settings',
        areas: [
          ['Tasks', 20],
          ['Settings', 11],
        ],
        screens: ['Tasks › list', 'Settings › form'],
        suspects: ['Counter off by one'],
        recent: ['#31 act "open Settings" → exit (on Settings › form)'],
      },
      notes,
    );
    expect(b).toContain('Areas visited (steps): Tasks (20), Settings (11).');
    expect(b).toContain("Already reported (don't report again): Counter off by one.");
    expect(b).toContain(notes);
    expect(b).toMatch(/Start with look\(\)\.$/);
  });
});
