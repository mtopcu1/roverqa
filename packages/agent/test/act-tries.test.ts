// One pointer input per act, and intent vs fumbling, through the act pipeline (host/act.ts): when the act's helper
// needs several inputs for one instruction, the inputs that got nowhere become retry facts with their own before and
// after frames, the act fact keeps only the inputs that got there, and a press the app ignored until the same target
// was pressed again is reported as a second click. Each case names the general class of UI behaviour it covers.
import { ActionFact, type SubStep } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActPipeline, type CapturedShot } from '../src/host/act.js';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { imageRefFor, solidPng } from '../src/image/png.js';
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
const BUTTON = { left: 200, top: 120, width: 60, height: 24 };
const FIELD = { left: 90, top: 20, width: 140, height: 24 };
const MENU = { left: 90, top: 60, width: 60, height: 20 };
const OPTION = { left: 90, top: 100, width: 60, height: 20 };

function action(
  index: number,
  action_type: string,
  prompt: string | null,
  rect: typeof BUTTON | null,
  typed: string | null = null,
): SubStep {
  return {
    index,
    kind: 'action',
    status: 'finished',
    started_at: new Date(t0).toISOString(),
    duration_ms: 50,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: prompt,
    center: rect ? [rect.left + Math.floor(rect.width / 2), rect.top + Math.floor(rect.height / 2)] : null,
    rect,
    action_type,
    typed_text: typed,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
  };
}

/** One input of a scripted helper: the screen it leaves after `reactMs` (null: no reaction), then the helper's wait. */
interface Press {
  sub: SubStep;
  shows: Buffer | null;
  waitMs: number;
}

/** Fake hands with a viewport a fact accepts (the screens stay small). */
class Wide extends FakeHands {
  override readonly viewport = { width: 1280, height: 720 };
}

/** A helper (like Midscene) that makes several inputs inside one act, re-planning between them. */
class Helper extends Wide {
  constructor(private readonly presses: Press[]) {
    super(SCREENS.list, []);
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    for (const p of this.presses) {
      await sleep(500);
      await opts?.onInput?.(p.sub.action_type ?? undefined);
      if (p.shows) {
        const to = p.shows;
        setTimeout(() => {
          this.current = to;
        }, 200);
      }
      await sleep(p.waitMs);
    }
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 1,
      mapped: { substeps: this.presses.map((p) => p.sub), planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
    };
  }
}

function pipeline(hands: FakeHands, credentials: { name: string; value: string }[] = []) {
  const facts: ActionFact[] = [];
  const stored = new Set<string>();
  const steps = new StepRecorder(sessionContext());
  const ch = credentialHands(hands, credentials);
  const shot = async (): Promise<Shot> => {
    const m = await ch.maskedShot();
    return { png: m.png, ref: imageRefFor(m.png, { masked: m.masked }) };
  };
  const capture = async (): Promise<CapturedShot> => ({ ...(await shot()), ms: 1 });
  const p = new ActPipeline({
    hands: ch,
    vision: noVision,
    timeouts: { act_ms: 60_000, settle_ms: 600, grace_ms: 3_000, slow_response_ms: 1_000 },
    now: () => Date.now(),
    sleep,
    steps,
    capture,
    peek: shot,
    store: (s) => void stored.add(s.ref.sha256),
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
  return { p, steps, capture, facts, stored };
}

async function runAct(hands: FakeHands, instruction: string, credentials: { name: string; value: string }[] = []) {
  const { p, steps, capture, facts, stored } = pipeline(hands, credentials);
  const draft = steps.begin(null);
  const done = (async () => {
    const before = await capture();
    const r = await p.run(draft, { instruction, browser: null, replay: null }, before);
    p.fact(draft.id, r, { instruction, browser: null }, before, r.change === 'none' ? 'inert' : 'local', [undefined, undefined]);
    return { r, before };
  })();
  await vi.advanceTimersByTimeAsync(60_000);
  const { r, before } = await done;
  for (const f of facts) ActionFact.parse(f);
  return { r, before, facts, stored };
}

beforeEach(() => {
  vi.useFakeTimers({ now: t0, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a control that needs two presses, pressed twice inside one act', () => {
  const presses = (gapMs: number): Press[] => [
    { sub: action(0, 'Tap', 'the Mark as complete button', BUTTON), shows: null, waitMs: gapMs },
    { sub: action(1, 'Tap', 'the Mark as complete button', BUTTON), shows: SCREENS.detail, waitMs: 2_000 },
  ];

  it('each press is its own fact: the ignored first press a retry, the working second the act, both signals set', async () => {
    const { r, before, facts, stored } = await runAct(new Helper(presses(4_000)), 'mark the item as complete');
    expect(facts.map((f) => [f.seq, f.role, f.retry_reason ?? null])).toEqual([
      [1, 'retry', 'no_reaction'],
      [2, 'act', null],
    ]);
    const [retry, act] = facts as [ActionFact, ActionFact];
    // The retry: the first press alone, from the screen before it to the screen right before the second press.
    expect(retry.action.sequence?.map((s) => s.target)).toEqual(['the Mark as complete button']);
    expect([retry.settle, retry.outcome, retry.timestamps.first_reaction_at]).toEqual(['no_reaction', 'inert', null]);
    expect(retry.before.sha256).toBe(before.ref.sha256);
    expect(retry.after?.sha256).toBe(imageRefFor(SCREENS.list).sha256);
    expect(stored.has(retry.after!.sha256)).toBe(true);
    // The act: the second press alone, timed from its own input, with the signals.
    expect(act.action.sequence).toHaveLength(1);
    expect(act.signals).toEqual(['repeated_input', 'first_input_no_reaction']);
    expect(Date.parse(act.timestamps.acted_at)).toBeGreaterThan(Date.parse(retry.timestamps.acted_at) + 4_000);
    expect(act.settle).toBe('settled');
    // The app ignored the first press for longer than the grace period: a second click, as the brain is told.
    expect(r.response?.reaction).toBe('second_click');
    expect(r.firstTry?.substeps).toBe(1);
  });

  it('a second press inside the grace period: still split and signalled, but no second-click report', async () => {
    const { r, facts } = await runAct(new Helper(presses(1_500)), 'mark the item as complete');
    expect(facts.map((f) => f.role)).toEqual(['retry', 'act']);
    expect(r.response?.reaction).not.toBe('second_click');
    expect(r.firstTry).toBeNull();
  });
});

describe('a detour undone inside one act (a dropdown opened, closed and opened again)', () => {
  it('the open-close pair is one retry; the act is the reopen and the pick, and replays only those', async () => {
    const open = solidPng(320, 180, [240, 240, 240], [{ rect: { left: 90, top: 80, width: 120, height: 80 }, rgb: [30, 30, 160] }]);
    const helper = new Helper([
      { sub: action(0, 'Tap', 'the Status dropdown', MENU), shows: open, waitMs: 2_000 },
      { sub: action(1, 'Tap', 'the Status dropdown', MENU), shows: SCREENS.list, waitMs: 2_000 },
      { sub: action(2, 'Tap', 'the Status dropdown', MENU), shows: open, waitMs: 2_000 },
      { sub: action(3, 'Tap', 'the Done option', OPTION), shows: SCREENS.detail, waitMs: 2_000 },
    ]);
    const { facts } = await runAct(helper, 'set the status to Done');
    expect(facts.map((f) => [f.role, f.retry_reason ?? null])).toEqual([
      ['retry', 'undone'],
      ['act', null],
    ]);
    const [retry, act] = facts as [ActionFact, ActionFact];
    expect(retry.action.sequence?.map((s) => s.target)).toEqual(['the Status dropdown', 'the Status dropdown']);
    // It reacted and came back: settled, inert on its own frames.
    expect([retry.settle, retry.outcome]).toEqual(['settled', 'inert']);
    expect(retry.timestamps.first_reaction_at).not.toBeNull();
    expect(act.action.sequence?.map((s) => s.target)).toEqual(['the Status dropdown', 'the Done option']);
    expect(act.signals).toEqual(['repeated_input']);
  });

  it('a select (the dropdown, then its option) stays one act fact with both inputs', async () => {
    const open = solidPng(320, 180, [240, 240, 240], [{ rect: { left: 90, top: 80, width: 120, height: 80 }, rgb: [30, 30, 160] }]);
    const helper = new Helper([
      { sub: action(0, 'Tap', 'the Status dropdown', MENU), shows: open, waitMs: 2_000 },
      { sub: action(1, 'Tap', 'the Done option', OPTION), shows: SCREENS.detail, waitMs: 2_000 },
    ]);
    const { r, facts } = await runAct(helper, 'set the status to Done');
    expect(r.tries).toBeNull();
    expect(facts).toHaveLength(1);
    expect([facts[0]!.role, facts[0]!.signals, facts[0]!.action.sequence?.length]).toEqual(['act', undefined, 2]);
  });
});

describe('a typed credential stays masked in the frames of a split act', () => {
  it('the retry press after typing into a field: its before frame has the field blurred', async () => {
    const value = 'hunter2-value';
    const typed = solidPng(320, 180, [240, 240, 240], [{ rect: { left: 95, top: 25, width: 120, height: 14 }, rgb: [10, 10, 10] }]);
    const helper = new Helper([
      { sub: action(0, 'Tap', 'the Password field', FIELD), shows: null, waitMs: 1_000 },
      { sub: action(1, 'Input', 'the Password field', FIELD, value), shows: typed, waitMs: 1_000 },
      { sub: action(2, 'Tap', 'the Sign in button', BUTTON), shows: null, waitMs: 4_000 },
      { sub: action(3, 'Tap', 'the Sign in button', BUTTON), shows: SCREENS.detail, waitMs: 2_000 },
    ]);
    const { facts } = await runAct(helper, 'sign in with {{cred:pw}}', [{ name: 'pw', value }]);
    const retry = facts.find((f) => f.role === 'retry')!;
    expect(retry.retry_reason).toBe('no_reaction');
    expect(retry.before.masked).toBe(true);
    expect(retry.before.sha256).not.toBe(imageRefFor(typed).sha256);
    expect(retry.after?.masked).toBe(true);
    expect(JSON.stringify(facts)).not.toContain(value);
  });
});

describe('the deep-locate retry: the first try is a retry fact of its own', () => {
  function script(retryRect: typeof BUTTON) {
    return new Wide(SCREENS.list, [
      {
        after: SCREENS.list,
        mapped: {
          substeps: [action(0, 'Tap', 'the Archive link', BUTTON)],
          planShots: new Map(),
          tokens: { input: 0, output: 0, calls: 0 },
        },
      },
      {
        after: SCREENS.detail,
        mapped: {
          substeps: [action(0, 'Tap', 'the Archive link', retryRect)],
          planShots: new Map(),
          tokens: { input: 0, output: 0, calls: 0 },
        },
      },
    ]);
  }

  it('same element both times (the app ignored the first click): retry no_reaction, then the act with the signals', async () => {
    const { r, facts } = await runAct(script(BUTTON), 'click the Archive link');
    expect(r.response?.reaction).toBe('second_click');
    expect(facts.map((f) => [f.role, f.retry_reason ?? null])).toEqual([
      ['retry', 'no_reaction'],
      ['act', null],
    ]);
    expect(facts[0]!.settle).toBe('no_reaction');
    expect(facts[1]!.signals).toEqual(['repeated_input', 'first_input_no_reaction']);
    expect(facts[1]!.action.sequence).toHaveLength(1);
  });

  it('another element on the retry (a missed small target): retry missed_target, no signals', async () => {
    const { r, facts } = await runAct(script({ left: 20, top: 150, width: 30, height: 12 }), 'click the Archive link');
    expect(r.response?.reaction).toBe('retry_elsewhere');
    expect(facts.map((f) => [f.role, f.retry_reason ?? null])).toEqual([
      ['retry', 'missed_target'],
      ['act', null],
    ]);
    expect(facts[1]!.signals).toBeUndefined();
  });
});
