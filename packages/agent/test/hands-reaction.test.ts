// The reaction watch (hands/reaction.ts): an act's first reaction and settle are measured from frames watched from
// the moment its real input reaches the page, not from the first look after the act's helper returned. A scripted
// screen reacts 300 ms after the input while the helper (Midscene: plan, act, re-plan with a vision call) takes 10 s.
import { ActionFact, type SubStep } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReactionWatch } from '../src/hands/index.js';
import { ActPipeline, type CapturedShot } from '../src/host/act.js';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { imageRefFor } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import type { ActOptions, ActOutcome } from '../src/runtime/hands.js';
import type { VisionCaller } from '../src/vision/client.js';
import { FakeHands, SCREENS, sessionContext } from './helpers/fixtures.js';

const noVision: VisionCaller = {
  endpoint: { id: null, name: 'unused' } as unknown as VisionCaller['endpoint'],
  call: async () => {
    throw new Error('no vision call expected');
  },
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const t0 = Date.parse('2026-12-01T10:00:00.000Z');

const tap = (prompt: string, startedAt: number): SubStep => ({
  index: 0,
  kind: 'action',
  status: 'finished',
  started_at: new Date(startedAt).toISOString(),
  duration_ms: 50,
  thought: null,
  output: null,
  yaml_flow: null,
  screenshot: null,
  observation_id: null,
  locate_prompt: prompt,
  center: [100, 50],
  rect: { left: 80, top: 40, width: 40, height: 20 },
  action_type: 'Tap',
  typed_text: null,
  key_name: null,
  scroll: null,
  tokens: null,
  error: null,
});

/**
 * A helper that plans for 2 s, sends the input, then waits and re-plans for 8 s more before it returns (10 s in all).
 * The page reacts `reactMs` after the input. `reports`: whether it calls the input hook (a port that can't tell doesn't).
 */
class SlowHelper extends FakeHands {
  override readonly viewport = { width: 1280, height: 720 };
  constructor(
    private readonly reactMs: number,
    private readonly reports = true,
  ) {
    super(SCREENS.list, []);
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    await sleep(2_000);
    if (this.reports) await opts?.onInput?.();
    const inputAt = Date.now();
    setTimeout(() => {
      this.current = SCREENS.detail;
    }, this.reactMs);
    await sleep(8_000);
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 10_000,
      // The dump's timing: the action started at the input and its sub-steps end at the re-plan.
      mapped: {
        substeps: [{ ...tap('the Open button', inputAt), duration_ms: 8_000 }],
        planShots: new Map(),
        tokens: { input: 0, output: 0, calls: 0 },
      },
    };
  }
}

function pipeline(hands: FakeHands) {
  const facts: ActionFact[] = [];
  const steps = new StepRecorder(sessionContext());
  const shot = async (): Promise<Shot> => {
    const png = await hands.screenshot();
    return { png, ref: imageRefFor(png, { masked: false }) };
  };
  const capture = async (): Promise<CapturedShot> => ({ ...(await shot()), ms: 1 });
  const p = new ActPipeline({
    hands: credentialHands(hands, []),
    vision: noVision,
    timeouts: { act_ms: 60_000, settle_ms: 600, grace_ms: 3_000, slow_response_ms: 1_000 },
    now: () => Date.now(),
    sleep,
    steps,
    capture,
    peek: shot,
    store: () => {},
    planShots: async (_draft, _mapped, refHash) => ({ passed: [], refHash }),
    facts: {
      context: { project_id: 'prj_test0001', job_id: 'job_test0001', session_id: 'ses_test0001', source: 'discovery' },
      send: (f) => void facts.push(f),
      dropped: (e) => {
        throw new Error(`fact dropped: ${e}`);
      },
    },
    baselineMs: 0,
  });
  return { p, steps, capture, facts };
}

/** Run an act and its fact while the fake clock runs. */
async function runAct(hands: FakeHands, instruction = 'click Open') {
  const { p, steps, capture, facts } = pipeline(hands);
  const draft = steps.begin(null);
  const done = (async () => {
    const before = await capture();
    const r = await p.run(draft, { instruction, browser: null, replay: null }, before);
    p.fact(draft.id, r, { instruction, browser: null }, before, 'exit', [undefined, undefined]);
    return r;
  })();
  await vi.advanceTimersByTimeAsync(30_000);
  const r = await done;
  return { r, fact: facts[0]! };
}

const ms = (a: string | null | undefined, b: string | null | undefined) => Date.parse(a ?? '') - Date.parse(b ?? '');

beforeEach(() => {
  vi.useFakeTimers({ now: t0, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('first reaction watched from the input', () => {
  it('a reaction 300 ms after the input reads as 300 ms, not the 8 s the helper took after it', async () => {
    const { r, fact } = await runAct(new SlowHelper(300));
    // Seen on the first frame after 300 ms (checks every 250 ms), long before the helper returned.
    expect(r.response).toMatchObject({ reaction: 'immediate', grace_used: false });
    expect(r.response?.response_ms).toBeGreaterThanOrEqual(300);
    expect(r.response?.response_ms).toBeLessThanOrEqual(300 + 250);
    expect(r.settle.result).toBe('settled');
    expect(r.settle.firstReactionMs).toBe(r.response?.response_ms);
    // Settled one quiet window after the reaction, not when the helper returned.
    expect(r.settle.settledMs).toBeLessThan(2_000);
    // The fact: acted at the input (2 s into the act), reacted within a check of 300 ms, no first-look bound.
    ActionFact.parse(fact);
    expect(ms(fact.timestamps.acted_at, new Date(t0).toISOString())).toBe(2_000);
    expect(ms(fact.timestamps.first_reaction_at, fact.timestamps.acted_at)).toBeLessThanOrEqual(550);
    expect(fact.timestamps.first_look_at).toBeUndefined();
    expect(ms(fact.timestamps.settled_at, fact.timestamps.acted_at)).toBeLessThan(2_000);
  });

  it('a reaction 1.5 s after the input is still timed from frames: slow, inside the grace period', async () => {
    const { r } = await runAct(new SlowHelper(1_500));
    expect(r.response).toMatchObject({ reaction: 'within_grace', grace_used: true });
    expect(r.response?.response_ms).toBeGreaterThanOrEqual(1_500);
    expect(r.response?.response_ms).toBeLessThanOrEqual(1_750);
  });

  it('a port that reports no input falls back to the first look, and the fact says it is only an upper bound', async () => {
    const { r, fact } = await runAct(new SlowHelper(300, false));
    // From the input as the dump times it, to the look after the helper returned: the whole wait.
    expect(r.response?.response_ms).toBeGreaterThanOrEqual(8_000);
    ActionFact.parse(fact);
    expect(fact.timestamps.first_look_at).toBe(fact.timestamps.first_reaction_at);
    expect(ms(fact.timestamps.first_look_at, fact.timestamps.acted_at)).toBeGreaterThanOrEqual(8_000);
  });

  it('an untimed act (press Escape) is not watched: its reaction is an upper bound in the fact, never a slow response', async () => {
    const { fact } = await runAct(new SlowHelper(300), 'press Escape');
    ActionFact.parse(fact);
    expect(fact.timestamps.first_reaction_at).not.toBeNull();
    expect(fact.timestamps.first_look_at).toBe(fact.timestamps.first_reaction_at);
  });
});

describe('ReactionWatch', () => {
  function watch(screen: { v: number }) {
    return new ReactionWatch<number>({
      now: () => Date.now(),
      sleep,
      frame: async () => screen.v,
      differ: (a, b) => a !== b,
      checkMs: 250,
      graceMs: 3_000,
      quietMs: 500,
    });
  }

  it('measures the last input of the act: each input restarts the watch against the screen right before it', async () => {
    const screen = { v: 0 };
    const w = watch(screen);
    const run = (async () => {
      await w.input();
      await sleep(100);
      screen.v = 1; // the dropdown opens
      await sleep(2_000);
      await w.input(); // the option is picked
      await sleep(600);
      screen.v = 2;
      await sleep(5_000);
      return w.stop();
    })();
    await vi.advanceTimersByTimeAsync(10_000);
    const o = await run;
    expect(o?.inputs).toBe(2);
    expect(o?.inputAt).toBe(t0 + 2_100);
    expect((o?.firstReactionAt ?? 0) - (o?.inputAt ?? 0)).toBe(750);
    expect(o?.lastChangeAt).toBe(o?.firstReactionAt);
  });

  it('gives up after the grace period without a reaction, and says none was seen', async () => {
    const screen = { v: 0 };
    const w = watch(screen);
    const run = (async () => {
      await w.input();
      await sleep(4_000);
      screen.v = 1; // after the grace period: not this input's reaction
      await sleep(1_000);
      return w.stop();
    })();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await run).toMatchObject({ inputs: 1, firstReactionAt: null, lastChangeAt: null });
  });

  it('keeps following a screen that changes again after it settled, and no input means nothing observed', async () => {
    const screen = { v: 0 };
    const w = watch(screen);
    const run = (async () => {
      await w.input();
      await sleep(300);
      screen.v = 1;
      await sleep(2_000);
      screen.v = 2; // a late change after the screen was still
      await sleep(2_000);
      return w.stop();
    })();
    await vi.advanceTimersByTimeAsync(5_000);
    const o = await run;
    expect((o?.lastChangeAt ?? 0) - (o?.firstReactionAt ?? 0)).toBeGreaterThanOrEqual(2_000);
    expect(await watch({ v: 0 }).stop()).toBeNull();
  });
});
