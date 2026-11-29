// Repro cause analysis on the agent: setup steps in a replay (wait, reload, scroll, act), no brain fallback for
// `shorten` jobs, and analysis jobs (one brain call → repro.analysis) with a scripted brain.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AnalysisStep,
  JobAssignment,
  ReproAnalysisRequest,
  ReproAnalysisResult,
  ReproAttempt,
  ReproStep,
  SetupAction,
} from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { claudeArgs, claudeEnv } from '../src/brain/claude.js';
import { claudeCliMissingDetail } from '../src/brain/find-cli.js';
import { JobRunner, type JobRunnerDeps } from '../src/job.js';
import { analysisPrompt, askBrainOnce, type BrainAnswer, parseAnalysisAnswer, runReproAnalysisJob } from '../src/repro/analysis.js';
import { type ReproJobDeps, runReproJob } from '../src/repro/index.js';
import type { ReplayDriver } from '../src/repro/replay.js';
import { type BrainRepro, ReproRunner } from '../src/repro/runner.js';
import type { VisionCaller } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS } from './helpers/fixtures.js';

type Attempt = z.infer<typeof ReproAttempt>;
const { list, detail, dialog } = SCREENS;

// ------------------------------------------------------------------------------------------------ setup steps

/** Records every replayed and setup action; the dialog (symptom) shows only once every setup action ran. */
class SetupDriver extends FakeHands implements ReplayDriver {
  readonly log: string[] = [];
  constructor(
    private readonly needs: string[],
    readonly canReload = true,
  ) {
    super(list);
    this.locations = [
      { match: 'open', rect: { left: 0, top: 0, width: 4, height: 4 } },
      { match: 'trigger', rect: { left: 0, top: 0, width: 4, height: 4 } },
    ];
    if (!canReload) (this as { browserAction?: unknown }).browserAction = undefined;
  }
  private settle() {
    const done = this.needs.every((n) => this.log.includes(n));
    this.current = done && this.log.includes('tap trigger') ? dialog : detail;
  }
  async perform(a: Parameters<ReplayDriver['perform']>[0]): Promise<void> {
    this.log.push(`tap ${a.locate_prompt}`);
    this.settle();
  }
  override async act(instruction: string): ReturnType<FakeHands['act']> {
    this.log.push(`act ${instruction}`);
    const r = await super.act(instruction);
    this.settle();
    return r;
  }
  override async scroll(direction: string, amount: string): Promise<void> {
    this.log.push(`scroll ${direction}:${amount}`);
  }
  async browserAction(action: 'back' | 'reload' | 'resize_narrow' | 'resize_restore') {
    this.log.push(action);
    return { ok: true, detail: action };
  }
}

const tapStep = (name: string, trigger = false): ReproStep => ({
  instruction: `click ${name}`,
  transition_id: null,
  expected_screen_id: null,
  trigger,
  actions: [{ action_type: 'Tap', center: [1, 1], text: null, key: null, scroll: null, locate_prompt: name }],
  expected_phash: null,
});
const setupStep = (action: Partial<SetupAction> & Pick<SetupAction, 'kind'>): ReproStep => {
  const a: SetupAction = { instruction: action.kind, wait_ms: null, scroll: null, ...action };
  return {
    instruction: a.instruction,
    transition_id: null,
    expected_screen_id: null,
    trigger: false,
    role: 'setup',
    setup: a,
  };
};

const vision: VisionCaller = {
  endpoint: assignment('http://127.0.0.1:9/v1').vision.insight,
  async call(img) {
    const answer = img.equals(dialog) ? 'yes' : 'no';
    return { text: JSON.stringify({ answer, explanation: answer }), reasoning: null, usage: { input: 1, output: 1 }, ms: 1, model: 'm' };
  },
};

function replayRunner(path: ReproStep[], drivers: () => SetupDriver, over: { purpose?: 'confirm' | 'shorten'; brain?: BrainRepro } = {}) {
  const a = assignment('http://127.0.0.1:9/v1');
  const link = new FakeLink();
  const made: SetupDriver[] = [];
  const clock = { t: 0 };
  const runner = new ReproRunner({
    assignment: {
      ...a,
      job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
      repro: {
        finding_id: 'fnd_test0001',
        path,
        symptom_check: 'Does the dialog show?',
        crop_hint: null,
        attempts: 1,
        purpose: over.purpose ?? 'shorten',
        hypothesis_id: over.purpose === 'confirm' ? null : 'hyp_test0001',
        reset: { url: null, command: null },
        title: 't',
        expected: 'e',
        actual: 'a',
        reported_steps: 's',
      },
    },
    link,
    agentId: 'agt_mock0001',
    vision,
    makeHands: async () => {
      const d = drivers();
      made.push(d);
      return d;
    },
    resetApp: async () => {},
    brain: over.brain ?? null,
    // Grace waits on a fake clock (a setup wait still takes its real time).
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  const attempts = () => (link.of('repro.result') as { attempt: Attempt }[]).map((x) => x.attempt);
  return { runner, made, attempts };
}

describe('setup steps in a replay', () => {
  it('performs wait, reload, scroll and act setup actions in path order, then reproduces', async () => {
    const path = [
      tapStep('open'),
      setupStep({ kind: 'wait', instruction: 'wait 50 ms', wait_ms: 50 }),
      setupStep({ kind: 'reload', instruction: 'Reload the page' }),
      setupStep({ kind: 'scroll', instruction: 'Scroll to the bottom', scroll: { direction: 'down', to_end: true } }),
      setupStep({ kind: 'act', instruction: 'focus the search field' }),
      tapStep('trigger', true),
    ];
    const t = replayRunner(path, () => new SetupDriver(['reload', 'scroll down:to_end', 'act focus the search field']));
    const started = Date.now();
    const r = await t.runner.run();
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(r.detail).toBe('1/1 attempts reproduced');
    expect(t.made[0]!.log).toEqual(['tap open', 'reload', 'scroll down:to_end', 'act focus the search field', 'tap trigger']);
    expect(t.attempts()[0]).toMatchObject({ mode: 'replay', outcome: 'reproduced' });
  });

  it('a reload on hands that cannot reload is a broken path, not a silent skip', async () => {
    const path = [setupStep({ kind: 'reload', instruction: 'Reload the page' }), tapStep('trigger', true)];
    const t = replayRunner(path, () => new SetupDriver([], false));
    await t.runner.run();
    expect(t.attempts()[0]).toMatchObject({
      outcome: 'inconclusive',
      reason: 'replay broke at step 1: these hands cannot reload the page',
      note: 'these hands cannot reload the page',
    });
  });

  it('shorten jobs never fall back to the brain; confirmation jobs still do', async () => {
    const calls: string[] = [];
    const brain: BrainRepro = {
      async run(h) {
        calls.push('brain');
        (h as SetupDriver).current = dialog;
        return { ok: true, note: null };
      },
    };
    const failing = () => {
      const d = new SetupDriver(['never']);
      d.act = async () => ({
        status: 'failed',
        summary: null,
        error: 'not found',
        ms: 1,
        mapped: { substeps: [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
      });
      return d;
    };
    const path = [setupStep({ kind: 'act', instruction: 'double-click Save quickly' }), tapStep('trigger', true)];
    const shorten = replayRunner(path, failing, { purpose: 'shorten', brain });
    await shorten.runner.run();
    expect(calls).toEqual([]);
    expect(shorten.attempts()[0]).toMatchObject({ outcome: 'inconclusive', note: 'setup step failed: not found' });

    const confirm = replayRunner(path, failing, { purpose: 'confirm', brain });
    await confirm.runner.run();
    expect(calls).toEqual(['brain']);
    expect(confirm.attempts()[0]).toMatchObject({ mode: 'brain', outcome: 'reproduced' });
  });
});

// ------------------------------------------------------------------------------------------------ analysis jobs

const T0 = '2026-11-20T10:00:00.000Z';
function step(n: number, over: Partial<AnalysisStep> = {}): AnalysisStep {
  return {
    n,
    step_id: `stp_step000${n}`,
    tool: 'act',
    instruction: `step ${n}`,
    thought: `why ${n}`,
    replayable: true,
    trigger: false,
    started_at: T0,
    gap_ms: n === 1 ? null : 1200,
    duration_ms: 800,
    wait_before_ms: 0,
    actions: [{ type: 'Tap', target: `button ${n}`, text: null, key: null, scroll: null, offset_ms: 10, duration_ms: 40 }],
    screen_before: { id: null, name: 'Board' },
    screen_after: { id: null, name: 'Board' },
    before: null,
    after: null,
    scroll_after: null,
    outcome: 'local',
    result: { status: 'ok', summary: `did ${n}` },
    ...over,
  };
}

function request(over: Partial<ReproAnalysisRequest> = {}): ReproAnalysisRequest {
  return {
    finding_id: 'fnd_test0001',
    layer: 'recorded',
    finding: {
      title: 'Counter off by one',
      severity: 'S3',
      expected: 'The counter matches the list.',
      actual: 'The counter shows one more.',
      symptom_check: 'Is the counter one higher?',
      reported_steps: 'Deleted a task while searching.',
    },
    steps: [
      step(1),
      step(2, {
        instruction: 'type "foo" in search',
        actions: [{ type: 'Input', target: 'search', text: 'foo', key: null, scroll: null, offset_ms: 0, duration_ms: 90 }],
      }),
      step(3, { wait_before_ms: 60_000 }),
      step(4, { trigger: true, instruction: 'open the board' }),
    ],
    environment: { viewport: { width: 1280, height: 800 }, locale: 'en-US', timezone: 'UTC', app_clock: null },
    tried: [],
    max: 2,
    ...over,
  };
}

describe('analysis prompt and answer', () => {
  it('puts every recorded step, the trigger, what was tried and the limit in the prompt', () => {
    const p = analysisPrompt(
      request({
        layer: 'inferred',
        max: 5,
        tried: [
          {
            layer: 'direct',
            summary: 'direct route',
            steps: ['open board'],
            status: 'not_reproduced',
            reproduced: 0,
            attempts: 3,
            note: null,
          },
        ],
      }),
    );
    expect(p).toContain('#2 stp_step0002');
    expect(p).toContain('text "foo"');
    expect(p).toContain('waited 60 s before acting');
    expect(p).toMatch(/#4 stp_step0004 \| act \| TRIGGER/);
    expect(p).toContain('- direct: direct route -> not_reproduced (0/3)');
    expect(p).toContain('Rank up to 5 hypotheses');
    expect(analysisPrompt(request())).toContain('Return up to 2 candidates');
    // Chains of state changes: every link, and the symptom kind when it is a change.
    expect(analysisPrompt(request())).toContain('the steps that create an item AND the step that deletes');
    expect(analysisPrompt(request())).not.toContain('Symptom kind');
    const change = request();
    change.finding = { ...change.finding, symptom_kind: 'change' };
    expect(analysisPrompt(change)).toContain('Symptom kind: change');
  });

  it('parses fenced JSON, drops unknown step ids and invalid entries, keeps no setup on the recorded layer, caps at max', () => {
    const answer = [
      'Here you go:',
      '```json',
      JSON.stringify({
        candidates: [
          {
            summary: 'search then delete',
            causes: [
              { step_id: 'stp_step0002', reason: 'sets the search' },
              { step_id: 'stp_unknown1', reason: 'x' },
            ],
            setup: [{ before_step_id: null, action: { kind: 'wait', instruction: 'wait', wait_ms: 10, scroll: null } }],
          },
          { summary: '' },
          { summary: 'second', causes: [{ step_id: 'stp_step0003', reason: 'r' }] },
          { summary: 'third', causes: [] },
        ],
      }),
      '```',
    ].join('\n');
    const r = parseAnalysisAnswer(answer, request());
    expect(r.error).toBeNull();
    expect(r.candidates).toEqual([
      { summary: 'search then delete', causes: [{ step_id: 'stp_step0002', reason: 'sets the search' }], setup: [] },
      { summary: 'second', causes: [{ step_id: 'stp_step0003', reason: 'r' }], setup: [] },
    ]);
  });

  it('keeps setup on the inferred layer and drops hypotheses with nothing to do', () => {
    const r = parseAnalysisAnswer(
      JSON.stringify({
        candidates: [
          {
            summary: 'needs a minute',
            setup: [{ before_step_id: 'stp_step0004', action: { kind: 'wait', instruction: 'wait 60 s', wait_ms: 60_000 } }],
          },
          { summary: 'empty', causes: [], setup: [] },
        ],
      }),
      request({ layer: 'inferred', max: 5 }),
    );
    expect(r.candidates).toEqual([
      {
        summary: 'needs a minute',
        causes: [],
        setup: [{ before_step_id: 'stp_step0004', action: { kind: 'wait', instruction: 'wait 60 s', wait_ms: 60_000, scroll: null } }],
      },
    ]);
  });

  it('reads an answer with a note after the JSON, and a bare array of candidates', () => {
    const one = { summary: 'search then delete', causes: [{ step_id: 'stp_step0002', reason: 'sets the search' }] };
    const want = [{ ...one, setup: [] }];
    const noted = parseAnalysisAnswer(`${JSON.stringify({ candidates: [one] })}\nNote: the {search} step matters most.`, request());
    expect(noted).toEqual({ candidates: want, error: null });
    expect(parseAnalysisAnswer(`Here: ${JSON.stringify([one])}`, request())).toEqual({ candidates: want, error: null });
  });

  it('reports what went wrong with an answer', () => {
    expect(parseAnalysisAnswer(null, request()).error).toBe('the brain answered nothing');
    expect(parseAnalysisAnswer('no idea', request()).error).toBe('the brain answered no JSON');
    expect(parseAnalysisAnswer('{"candidates": [', request()).error).toBe('the brain answered no JSON');
    expect(parseAnalysisAnswer('{"candidates": [}', request()).error).toBe('the brain answered invalid JSON');
    expect(parseAnalysisAnswer('{"x": 1}', request()).error).toBe('the brain answered JSON without "candidates"');
    expect(parseAnalysisAnswer('{"candidates": [{"summary": ""}]}', request()).error).toBe('no valid candidate in the answer');
    // Nothing needed is a valid answer.
    expect(parseAnalysisAnswer('{"candidates": []}', request())).toEqual({ candidates: [], error: null });
  });

  it('asks claude without tools or MCP servers', () => {
    const args = claudeArgs({ model: 'm', systemPrompt: 'sys', mcpConfigPath: '/tmp/no-mcp.json' });
    expect(args).toEqual(expect.arrayContaining(['-p', '--strict-mcp-config', '--tools', '']));
    expect(args).not.toContain('--allowedTools');
    expect(args).not.toContain('--resume');
  });
});

function analysisAssignment(req: ReproAnalysisRequest): JobAssignment {
  const a = assignment('http://127.0.0.1:9/v1');
  return {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: req.finding_id },
    repro: null,
    repro_analysis: req,
  };
}

const answerWith = (text: string | null, error: string | null = null): BrainAnswer => ({
  text,
  error,
  results: [
    {
      kind: 'result',
      sessionId: 's',
      isError: error !== null,
      costUsd: 0.0123,
      durationMs: 4000,
      usage: { input: 5000, output: 300, cacheRead: 0, cacheWrite: 0 },
      model: 'brain-model',
      text,
    },
  ],
});

describe('one question to the brain', () => {
  const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));
  const ask = (plan: unknown[], extra: { timeoutMs?: number; killGraceMs?: number } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ask-once-'));
    return askBrainOnce({
      claudeBin: FAKE_CLAUDE,
      model: 'm',
      systemPrompt: 'sys',
      prompt: 'which steps matter?',
      env: claudeEnv(process.env, { FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) }),
      cwd: dir,
      timeoutMs: extra.timeoutMs ?? 20_000,
      killGraceMs: extra.killGraceMs,
    });
  };

  it('returns the answer text of a real CLI run', async () => {
    const a = await ask([{ text: '{"candidates": []}' }]);
    expect(a.error).toBeNull();
    expect(a.text).toBe('{"candidates": []}');
    expect(a.results).toHaveLength(1);
  }, 20_000);

  it('kills a CLI that ignores SIGTERM after the time limit, and says it timed out', async () => {
    const t0 = Date.now();
    const a = await ask([{ hang: true, ignoreTerm: true }], { timeoutMs: 300, killGraceMs: 300 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(a.text).toBeNull();
    expect(a.error).toMatch(/did not answer within 0\.3 s/);
  }, 20_000);
});

describe('analysis jobs', () => {
  it('asks once and answers with repro.analysis, usage purpose repro_analysis, job completed', async () => {
    const link = new FakeLink();
    const prompts: string[] = [];
    const r = await runReproAnalysisJob({
      assignment: analysisAssignment(request()),
      link,
      agentId: 'agt_mock0001',
      claudeBin: 'claude',
      env: {},
      ask: async (o) => {
        prompts.push(o.prompt);
        expect(o.systemPrompt).toMatch(/JSON only/);
        return answerWith('{"candidates": [{"summary": "search first", "causes": [{"step_id": "stp_step0002", "reason": "search"}]}]}');
      },
    });
    expect(prompts).toHaveLength(1);
    expect(r.status).toBe('completed');
    expect(link.durable.map((d) => d.type)).toEqual(['job.accepted', 'job.status', 'usage', 'repro.analysis', 'job.status']);
    const msg = link.of('repro.analysis')[0] as ReproAnalysisResult;
    expect(msg).toMatchObject({ finding_id: 'fnd_test0001', layer: 'recorded', error: null });
    expect(msg.candidates.map((c) => c.summary)).toEqual(['search first']);
    expect((link.of('usage')[0] as { records: { purpose: string; source: string; cost_usd: number }[] }).records[0]).toMatchObject({
      source: 'brain',
      purpose: 'repro_analysis',
      cost_usd: 0.0123,
    });
    expect(link.of('job.status').at(-1)).toMatchObject({ status: 'completed', detail: '1 candidate(s)' });
  });

  it('a brain error is still an answer: repro.analysis carries it and control escalates', async () => {
    const link = new FakeLink();
    await runReproAnalysisJob({
      assignment: analysisAssignment(request({ layer: 'inferred' })),
      link,
      agentId: 'agt_mock0001',
      claudeBin: 'claude',
      env: {},
      ask: async () => answerWith(null, 'usage limit reached'),
    });
    expect(link.of('repro.analysis')[0]).toMatchObject({ layer: 'inferred', candidates: [], error: 'usage limit reached' });
    expect(link.of('job.status').at(-1)).toMatchObject({ status: 'completed', detail: 'analysis failed: usage limit reached' });
  });

  it('a stopped job answers nothing', async () => {
    const link = new FakeLink();
    const r = await runReproAnalysisJob({
      assignment: analysisAssignment(request()),
      link,
      agentId: 'agt_mock0001',
      claudeBin: 'claude',
      env: {},
      isStopped: () => true,
      ask: async () => answerWith('{"candidates": []}'),
    });
    expect(r.status).toBe('cancelled');
    expect(link.of('repro.analysis')).toEqual([]);
  });

  it('runReproJob takes analysis jobs instead of rejecting them (no browser is started)', async () => {
    const link = new FakeLink();
    let browsers = 0;
    const r = await runReproJob(
      {
        assignment: analysisAssignment(request()),
        link,
        agentId: 'agt_mock0001',
        // A claude binary that doesn't exist: the job still answers, with the error and its fix.
        claudeBin: '/nonexistent/claude',
        env: {},
        makeHands: async () => {
          browsers++;
          throw new Error('no browser for analysis jobs');
        },
      } as unknown as ReproJobDeps,
      () => false,
    );
    expect(browsers).toBe(0);
    expect(link.of('job.rejected')).toEqual([]);
    expect(r.status).toBe('completed');
    expect((link.of('repro.analysis')[0] as ReproAnalysisResult).error).toMatch(/^Claude CLI not found on this agent/);
  });
});

describe('an agent without the Claude CLI', () => {
  const missing = '/nonexistent/claude-not-installed';

  it('a repro analysis job fails at once with the fix, not with a spawn error', async () => {
    const link = new FakeLink();
    const runner = new JobRunner({
      assignment: analysisAssignment(request()),
      link,
      agentId: 'agt_mock0001',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: missing,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new FakeHands(list, []),
      vision,
      env: {},
    });
    const r = await runner.run();
    expect(r.status).toBe('failed');
    expect(r.detail).toBe(claudeCliMissingDetail(missing));
    expect(link.of('job.status').at(-1)).toMatchObject({ status: 'failed', detail: claudeCliMissingDetail(missing) });
    expect(link.of('repro.analysis')).toEqual([]);
  });

  it('a one-shot question says the CLI is missing, with the fix', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ask-missing-'));
    const a = await askBrainOnce({
      claudeBin: missing,
      model: 'm',
      systemPrompt: 'sys',
      prompt: 'q',
      env: {},
      cwd: dir,
      timeoutMs: 5_000,
    });
    expect(a.text).toBeNull();
    expect(a.error).toBe(claudeCliMissingDetail(missing));
  });
});
