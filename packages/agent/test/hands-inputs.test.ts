// One input per device action (hands/inputs.ts, host/act.ts): what the hands write for the device actions of an act.
// Each case names the general class of UI behaviour it covers. Frames are small solid images, told apart by hash.
import { checkStreams, type Input, type StreamRecord, StreamRecord as StreamRecordSchema, type SubStep } from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { directInput, InputRecorder, inputKindOf } from '../src/hands/inputs.js';
import { ActPipeline, type ActRequest, type CapturedShot } from '../src/host/act.js';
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
const STREAM = 'stm_01JD0000000000000000000000';
const OPTION = { left: 90, top: 100, width: 60, height: 20 };

function action(index: number, action_type: string, prompt: string | null, extra: Partial<SubStep> = {}): SubStep {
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
    center: prompt ? [OPTION.left + 30, OPTION.top + 10 + index] : null,
    rect: prompt ? OPTION : null,
    action_type,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
    ...extra,
  };
}

/** A screen with `n` options ticked: each tick is a block of its own, so every screen differs from the others. */
const ticked = (n: number) =>
  solidPng(
    320,
    180,
    [240, 240, 240],
    Array.from({ length: n }, (_, i) => ({
      rect: { left: 20 + i * 50, top: 40, width: 40, height: 40 },
      rgb: [20, 90, 200] as [number, number, number],
    })),
  );

/** One device action of a scripted helper: the screen it leaves after 200 ms (null: no reaction), then the helper's wait. */
interface Press {
  sub: SubStep;
  shows: Buffer | null;
  waitMs: number;
}

class Wide extends FakeHands {
  override readonly viewport = { width: 1280, height: 720 };
}

/** A helper that makes several device actions inside one act, re-planning between them. `reports`: it calls the input hook. */
class Helper extends Wide {
  constructor(
    start: Buffer,
    private readonly presses: Press[],
    private readonly reports = true,
  ) {
    super(start, []);
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    for (const p of this.presses) {
      await sleep(500);
      if (this.reports) await opts?.onInput?.(p.sub.action_type ?? undefined);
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

function setup(hands: FakeHands, planShotsMs = 0) {
  const records: StreamRecord[] = [];
  const stored = new Set<string>();
  const steps = new StepRecorder(sessionContext());
  const ch = credentialHands(hands, []);
  const shot = async (): Promise<Shot> => {
    const m = await ch.maskedShot();
    return { png: m.png, ref: imageRefFor(m.png, { masked: m.masked }) };
  };
  const capture = async (): Promise<CapturedShot> => ({ ...(await shot()), ms: 1 });
  const recorder = new InputRecorder({
    stream: STREAM,
    environment: () => ({ viewport: { w: 1280, h: 720 }, app_instance: 'app-1' }),
    send: (r) => void records.push(r),
    store: (s) => void stored.add(s.ref.sha256),
  });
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
    // The plan screenshots of an act can cost a vision call of the agent's own.
    planShots: async (_draft, _mapped, refHash) => {
      if (planShotsMs) await sleep(planShotsMs);
      return { passed: [], refHash };
    },
    records: recorder,
  });
  const act = async (instruction: string, over: Partial<ActRequest> = {}) => {
    const draft = steps.begin(null);
    const done = (async () => {
      const before = await capture();
      return p.run(draft, { instruction, browser: null, replay: null, ...over }, before);
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    return done;
  };
  return { act, records, stored, recorder };
}

const inputsOf = (records: StreamRecord[]): Input[] => records.flatMap((r) => (r.type === 'input' ? [r.input] : []));
const hashOf = (png: Buffer) => imageRefFor(png).sha256;

beforeEach(() => {
  vi.useFakeTimers({ now: t0, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a selection made with several presses inside one act (a multi-select, a date picked from a calendar)', () => {
  const fiveTaps = (): Press[] =>
    [1, 2, 3, 4, 5].map((n) => ({ sub: action(n - 1, 'Tap', `option ${n}`), shows: ticked(n), waitMs: 2_000 }));

  it('a selection made with five taps is recorded as five inputs, each with its own frames, and the after frame of one is the before frame of the next', async () => {
    const { act, records, stored } = setup(new Helper(ticked(0), fiveTaps()));
    const r = await act('select the first five options', { thought: 'All five should be selectable.' });
    const inputs = inputsOf(records);
    expect(inputs.map((i) => [i.seq, i.kind, i.target.said])).toEqual([
      [0, 'press', 'option 1'],
      [1, 'press', 'option 2'],
      [2, 'press', 'option 3'],
      [3, 'press', 'option 4'],
      [4, 'press', 'option 5'],
    ]);
    // Each input has the screen right before it and the screen it left.
    expect(inputs.map((i) => [i.frames.before, i.frames.after])).toEqual(
      [0, 1, 2, 3, 4].map((n) => [hashOf(ticked(n)), hashOf(ticked(n + 1))]),
    );
    for (const [n, i] of inputs.entries()) if (n > 0) expect(i.frames.before).toBe(inputs[n - 1]?.frames.after);
    // Every frame an input names was stored.
    for (const i of inputs) expect([stored.has(i.frames.before), stored.has(i.frames.after)]).toEqual([true, true]);
    // One act spans them, in the brain's words, written after its last input.
    const last = records.at(-1);
    expect(last?.type === 'act' && last.act).toMatchObject({
      first_seq: 0,
      last_seq: 4,
      said: { instruction: 'select the first five options', thought: 'All five should be selectable.' },
    });
    expect(new Set(inputs.map((i) => i.act_id)).size).toBe(1);
    expect(r.inputIds).toEqual(inputs.map((i) => i.id));
    // The records pass the contract and the order rules of a stream.
    for (const rec of records) StreamRecordSchema.parse(rec);
    expect(checkStreams(records).problems).toEqual([]);
    expect(inputs.every((i) => i.cause.type === 'brain')).toBe(true);
  });

  it('each press that the watch saw react has a measured first reaction of its own', async () => {
    const { act, records } = setup(new Helper(ticked(0), fiveTaps()));
    await act('select the first five options');
    for (const i of inputsOf(records)) {
      expect(i.reaction.first.type).toBe('measured');
      expect(i.reaction.first.type === 'measured' && i.reaction.first.ms).toBeLessThan(1_000);
    }
  });

  it('a press the app ignored, then the same press again: two inputs, the first with no reaction on unchanged frames', async () => {
    const helper = new Helper(ticked(0), [
      { sub: action(0, 'Tap', 'option 1'), shows: null, waitMs: 4_000 },
      { sub: action(1, 'Tap', 'option 1'), shows: ticked(1), waitMs: 2_000 },
    ]);
    const { act, records } = setup(helper);
    await act('select option 1');
    const [first, second] = inputsOf(records);
    expect(first?.frames.before).toBe(first?.frames.after);
    expect(first?.reaction.first).toEqual({ type: 'none_within', ms: 3_000 });
    expect(second?.reaction.first.type).toBe('measured');
    expect(checkStreams(records).problems).toEqual([]);
  });
});

describe('the kind of an input is the device action that ran', () => {
  it('an instruction worded as one thing and performed as another is recorded as what was performed', async () => {
    // The words say "scroll"; the device typed and pressed a key (a search box that scrolls to its match).
    const helper = new Helper(ticked(0), [
      { sub: action(0, 'Input', 'the search box', { typed_text: 'invoices' }), shows: ticked(1), waitMs: 1_000 },
      { sub: action(1, 'KeyboardPress', null, { key_name: 'Enter' }), shows: ticked(2), waitMs: 1_000 },
    ]);
    const { act, records } = setup(helper);
    await act('scroll to the invoices section');
    expect(inputsOf(records).map((i) => [i.kind, i.value])).toEqual([
      ['type', { text: 'invoices', masked: false }],
      ['key', { key: 'Enter', masked: false }],
    ]);
    // The watch saw both react; that the words read like an act with nothing to show changes no measurement.
    expect(inputsOf(records).map((i) => i.reaction.first.type)).toEqual(['measured', 'measured']);
  });

  it('every device action name has one kind, and a name nobody knows has none', () => {
    expect(
      ['Tap', 'DoubleClick', 'RightClick', 'Hover', 'Input', 'KeyboardPress', 'Scroll', 'DragAndDrop', 'GoBack', 'Reload', 'Sleep'].map(
        inputKindOf,
      ),
    ).toEqual(['press', 'press', 'press', 'hover', 'type', 'key', 'scroll', 'drag', 'navigate', 'reload', 'wait']);
    expect(inputKindOf('scroll down a page')).toBeNull();
    expect(inputKindOf('Teleport')).toBeNull();
  });

  it('a device action without a kind is sent as rejected, and the next input follows a gap record', async () => {
    const helper = new Helper(ticked(0), [
      { sub: action(0, 'Teleport', 'option 1'), shows: ticked(1), waitMs: 1_000 },
      { sub: action(1, 'Tap', 'option 2'), shows: ticked(2), waitMs: 1_000 },
    ]);
    const { act, records } = setup(helper);
    await act('select two options');
    expect(records.map((r) => r.type)).toEqual(['rejected', 'gap', 'input', 'act']);
    const rejected = records[0];
    expect(rejected?.type === 'rejected' && [rejected.rejected.kind, rejected.rejected.reason]).toEqual([
      'input',
      'the device action "Teleport" has no input kind',
    ]);
    const gap = records[1];
    expect(gap?.type === 'gap' && [gap.gap.after_seq, gap.gap.reason]).toEqual([-1, 'gap_in_stream']);
    expect(inputsOf(records).map((i) => i.seq)).toEqual([0]);
    expect(checkStreams(records).problems).toEqual([]);
  });
});

describe('a reaction time that includes work of the agent is at most, never measured (I7)', () => {
  it('a reaction first seen on the look after the vision call of the agent is at most that long', async () => {
    // The helper does not say when its input reached the page, so nothing watched from the input: the change is first
    // seen on the look after the act returned and its plan screenshots were read (a vision call of 2 s).
    const helper = new Helper(ticked(0), [{ sub: action(0, 'Tap', 'option 1'), shows: ticked(1), waitMs: 1_000 }], false);
    const { act, records } = setup(helper, 2_000);
    await act('select option 1');
    const [input] = inputsOf(records);
    expect(input?.reaction.first.type).toBe('at_most');
    expect(input?.reaction.settled.type).toBe('at_most');
  });

  it('a reaction the watch saw from the input, while the helper was still busy, is measured', async () => {
    const helper = new Helper(ticked(0), [{ sub: action(0, 'Tap', 'option 1'), shows: ticked(1), waitMs: 8_000 }]);
    const { act, records } = setup(helper, 2_000);
    await act('select option 1');
    const [input] = inputsOf(records);
    expect(input?.reaction.first.type).toBe('measured');
    expect(input?.reaction.first.type === 'measured' && input.reaction.first.ms).toBeLessThan(1_000);
  });
});

describe('frames between two acts (I6)', () => {
  it('the next act starts on the frame the last one ended on when the screen is unchanged', async () => {
    const hands = new Helper(ticked(0), [{ sub: action(0, 'Tap', 'option 1'), shows: ticked(1), waitMs: 1_000 }]);
    const { act, records } = setup(hands);
    await act('select option 1');
    hands.current = ticked(1);
    await act('select option 1 again');
    const [a, b] = inputsOf(records);
    expect(b?.frames.before).toBe(a?.frames.after);
    expect(records.some((r) => r.type === 'gap')).toBe(false);
    expect(checkStreams(records).problems).toEqual([]);
  });

  it('a screen that changed between two acts, with no input of the agent, is a gap record before the next input', async () => {
    const hands = new Helper(ticked(0), [{ sub: action(0, 'Tap', 'option 1'), shows: ticked(1), waitMs: 1_000 }]);
    const { act, records } = setup(hands);
    await act('select option 1');
    // The app moves on by itself (a notice that closes, a list that reloads) while the brain thinks.
    hands.current = SCREENS.dialog;
    await act('select option 1 again');
    expect(records.map((r) => r.type)).toEqual(['input', 'act', 'gap', 'input', 'act']);
    const gap = records[2];
    expect(gap?.type === 'gap' && [gap.gap.after_seq, gap.gap.reason]).toEqual([0, 'not_watched']);
    expect(inputsOf(records)[1]?.frames.before).toBe(hashOf(SCREENS.dialog));
    expect(checkStreams(records).problems).toEqual([]);
  });
});

describe('an act the planner could not carry out', () => {
  it('no device action ran: nothing is written, not an input and not an act', async () => {
    const { act, records } = setup(new Helper(ticked(0), []));
    const r = await act('select the option that is not there');
    expect(records).toEqual([]);
    expect(r.inputIds).toEqual([]);
  });
});

describe('a device call the hands make themselves (a scroll, a hover probe, a reload, a wait)', () => {
  const shotOf = (png: Buffer): Shot => ({ png, ref: imageRefFor(png) });
  const direct = (recorder: InputRecorder, hands: FakeHands, device: string, to: Buffer | null) => {
    const act = recorder.act({ instruction: 'scroll down' });
    const done = directInput(act, {
      device,
      perform: async () => {
        await sleep(300);
        if (to) hands.current = to;
      },
      look: async () => shotOf(hands.current),
      now: () => Date.now(),
      changed: (a, b) => !a.equals(b),
      cause: { type: 'probe' },
      value: { delta: { x: 0, y: 600 } },
    });
    return { act, done };
  };

  it('a scroll that moved the page is one input between its two frames, changed at most as long ago as the call took', async () => {
    const hands = new Wide(ticked(0), []);
    const { records, recorder } = setup(hands);
    const { act, done } = direct(recorder, hands, 'Scroll', ticked(1));
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    act.close();
    const [input] = inputsOf(records);
    expect([input?.kind, input?.cause, input?.value]).toEqual(['scroll', { type: 'probe' }, { delta: { x: 0, y: 600 }, masked: false }]);
    expect([input?.frames.before, input?.frames.after]).toEqual([hashOf(ticked(0)), hashOf(ticked(1))]);
    expect(input?.reaction.first).toEqual({ type: 'at_most', ms: 300 });
    expect(records.map((r) => r.type)).toEqual(['input', 'act']);
    expect(checkStreams(records).problems).toEqual([]);
  });

  it('a scroll at the end of a page changes nothing: still an input, with no reaction within the time watched', async () => {
    const hands = new Wide(ticked(0), []);
    const { records, recorder } = setup(hands);
    const { act, done } = direct(recorder, hands, 'Scroll', null);
    await vi.advanceTimersByTimeAsync(1_000);
    await done;
    act.close();
    const [input] = inputsOf(records);
    expect(input?.frames.before).toBe(input?.frames.after);
    expect(input?.reaction.settled).toEqual({ type: 'none_within', ms: 300 });
  });
});

const outcomeOf = (status: 'ok' | 'failed', substeps: SubStep[]): ActOutcome => ({
  status,
  summary: status === 'ok' ? 'done' : null,
  error: status === 'ok' ? null : 'the entry could not run',
  ms: 1,
  mapped: { substeps, planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
});

describe('a recorded flow that breaks half way, then the planner takes over (a route whose second step is gone)', () => {
  /** The flow's first entry presses and the screen moves on; its second breaks; the planner then presses once. */
  class Flow extends Wide {
    override async replay(entries: Record<string, unknown>[], opts?: ActOptions): Promise<ActOutcome> {
      this.replays.push(entries);
      await sleep(300);
      await opts?.onInput?.('Tap');
      this.current = ticked(1);
      await sleep(1_000);
      return outcomeOf('failed', [action(0, 'Tap', 'option 1')]);
    }
    override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
      this.acts.push(instruction);
      await sleep(500);
      await opts?.onInput?.('Tap');
      setTimeout(() => {
        this.current = ticked(2);
      }, 200);
      await sleep(2_000);
      return outcomeOf('ok', [action(0, 'Tap', 'option 2')]);
    }
  }

  it('the press the broken flow made is an input too, before the press of the planner, with no gap between them', async () => {
    const { act, records } = setup(new Flow(ticked(0), []));
    await act('select option 2', { replay: [{ aiTap: 'option 1' }, { aiTap: 'an option that is gone' }] });
    const inputs = inputsOf(records);
    expect(inputs.map((i) => [i.kind, i.frames.before, i.frames.after])).toEqual([
      ['press', hashOf(ticked(0)), hashOf(ticked(1))],
      ['press', hashOf(ticked(1)), hashOf(ticked(2))],
    ]);
    expect(inputs[1]?.target.said).toBe('option 2');
    expect(records.map((r) => r.type)).toEqual(['input', 'input', 'act']);
    expect(checkStreams(records).problems).toEqual([]);
  });
});

describe('a press answered by something that shows and goes again (a notice, a flash) before the agent looks', () => {
  class Flash extends Wide {
    override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
      this.acts.push(instruction);
      await sleep(500);
      await opts?.onInput?.('Tap');
      const was = this.current;
      setTimeout(() => {
        this.current = ticked(3);
      }, 200);
      setTimeout(() => {
        this.current = was;
      }, 900);
      await sleep(2_500);
      return outcomeOf('ok', [action(0, 'Tap', 'save')]);
    }
  }

  it('the reaction the watch saw is recorded, never "none within", though the screen ended where it began', async () => {
    const { act, records } = setup(new Flash(ticked(0), []));
    await act('click save');
    const inputs = inputsOf(records);
    expect(inputs.length).toBeGreaterThan(0);
    for (const i of inputs) {
      expect(i.frames.before).toBe(i.frames.after);
      expect(i.reaction.first.type).toBe('measured');
      expect(i.reaction.first.type === 'measured' && i.reaction.first.ms).toBeLessThan(1_000);
      // When it was back is known only from a look after work of the agent.
      expect(i.reaction.settled.type).toBe('at_most');
    }
    expect(checkStreams(records).problems).toEqual([]);
  });
});

describe('a screen that changes again while the agent reads its plan screenshots (I7)', () => {
  class Late extends Wide {
    override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
      this.acts.push(instruction);
      await sleep(500);
      await opts?.onInput?.('Tap');
      setTimeout(() => {
        this.current = ticked(1);
      }, 200);
      setTimeout(() => {
        this.current = ticked(2);
      }, 5_000);
      await sleep(3_000);
      return outcomeOf('ok', [action(0, 'Tap', 'save')]);
    }
  }

  it('the first reaction the watch saw is measured; when the screen came to rest is at most, nobody looked in between', async () => {
    const { act, records } = setup(new Late(ticked(0), []), 4_000);
    await act('click save');
    const [input] = inputsOf(records);
    expect(input?.frames.after).toBe(hashOf(ticked(2)));
    expect(input?.reaction.first.type).toBe('measured');
    // The bound is the look that showed the screen at rest (7 s after the input), not the first rest the watch saw.
    expect(input?.reaction.settled.type).toBe('at_most');
    expect(input?.reaction.settled.type === 'at_most' && input.reaction.settled.ms).toBeGreaterThanOrEqual(5_000);
  });
});

describe('a window resize', () => {
  it('is no input of the app: a gap record says the next input starts on another screen', async () => {
    class Resizable extends Helper {
      async browserAction(): Promise<{ ok: boolean; detail: string }> {
        return { ok: true, detail: 'resized' };
      }
    }
    const hands = new Resizable(ticked(0), [{ sub: action(0, 'Tap', 'option 1'), shows: ticked(1), waitMs: 1_000 }]);
    const { act, records } = setup(hands);
    await act('select option 1');
    await act('make the window narrow', { browser: 'resize_narrow' });
    expect(records.map((r) => r.type)).toEqual(['input', 'act', 'gap']);
    const gap = records[2];
    expect(gap?.type === 'gap' && [gap.gap.after_seq, gap.gap.reason]).toEqual([0, 'not_tracked']);
  });
});
