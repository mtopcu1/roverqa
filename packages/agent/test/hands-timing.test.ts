// Discovery and replay measure a response the same way (hands/): from the input, never from before Rover's own
// work (a vision locate, the settle wait). A fake clock that the sleeps and a slow fake locate advance, a fake screen
// that changes a given time after the click, and a mocked vision endpoint for the repro's checks.
import {
  type JobAssignment,
  Persona,
  type ReplayAction,
  ReproAttempt,
  type ReproStep,
  Timeouts,
  type UsageRecord,
  VisionCostPolicy,
} from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEEP_LOCATE_CROP_PX } from '../src/hands/deep-locate.js';
import { BrowserHands, type LocateOptions, type ReplayDriver, SharedHands } from '../src/hands/index.js';
import { perceptualHash, pngSize, rectAround } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import { ReproRunner } from '../src/repro/runner.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision((req) =>
    // Deep-locate's second pass: the element sits in the right half of the crop's centre (normalised 0-1000).
    req.prompt.includes('bbox_2d') ? '{"bbox_2d": [500, 470, 540, 530]}' : JSON.stringify({ answer: 'yes', explanation: 'checked' }),
  ).start();
});
afterAll(() => vision.stop());

const trigger: ReproStep = {
  instruction: 'click Edit',
  transition_id: null,
  expected_screen_id: null,
  trigger: true,
  actions: [{ action_type: 'Tap', center: [140, 50], text: null, key: null, scroll: null, locate_prompt: 'Edit' }],
  expected_phash: null,
  from_screen: { screen_id: null, name: 'List', phash: perceptualHash(SCREENS.list) },
};

/** A fresh app whose dialog opens `delay` ms after the click; its vision locate takes `locateMs` of the fake clock. */
class Driver extends FakeHands implements ReplayDriver {
  private opensAt: number | null = null;
  clickedAt: number[] = [];
  clickedOn: ([number, number] | null)[] = [];
  constructor(
    private readonly delay: number,
    private readonly locateMs: number,
    private readonly clock: { t: number },
  ) {
    super(SCREENS.list, []);
    this.locations = [{ match: 'Edit', rect: { left: 130, top: 40, width: 20, height: 20 } }];
  }
  locateOpts: (LocateOptions | undefined)[] = [];
  override async locate(prompt: string, opts?: LocateOptions) {
    this.locateOpts.push(opts);
    this.clock.t += this.locateMs;
    return super.locate(prompt);
  }
  async perform(a: ReplayAction): Promise<void> {
    this.clickedAt.push(this.clock.t);
    this.clickedOn.push(a.center);
    this.opensAt = this.clock.t + this.delay;
  }
  override async screenshot(): Promise<Buffer> {
    if (this.opensAt !== null && this.clock.t >= this.opensAt) this.current = SCREENS.dialog;
    return this.current;
  }
}

function repro(delay: number, locateMs: number, settleMs?: number, cropWhenRegionKnown?: boolean) {
  const clock = { t: 0 };
  const link = new FakeLink();
  const a = assignment('http://127.0.0.1:9/v1');
  const asg: JobAssignment = {
    ...a,
    vision: {
      ...a.vision,
      cost: { ...a.vision.cost, crop_when_region_known: cropWhenRegionKnown ?? a.vision.cost.crop_when_region_known },
    },
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: {
      finding_id: 'fnd_test0001',
      path: [trigger],
      symptom_check: 'Did the screen take longer than 1000 ms to react to "click Edit"?',
      crop_hint: null,
      attempts: 1,
      purpose: 'confirm',
      hypothesis_id: null,
      reset: { url: null, command: null },
      title: 't',
      expected: 'the edit dialog opens',
      actual: 'a',
      reported_steps: 's',
      response_check: { kind: 'slow_response', grace_ms: 3000, check_ms: 250, slow_response_ms: 1000 },
    },
  };
  const drivers: Driver[] = [];
  const runner = new ReproRunner({
    assignment: asg,
    link,
    agentId: 'agt_mock0001',
    vision: new VisionClient(visionEndpoint(vision.url)),
    makeHands: async () => {
      const d = new Driver(delay, locateMs, clock);
      drivers.push(d);
      return d;
    },
    resetApp: async () => {},
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    hostLoad: () => 0.2,
    ...(settleMs !== undefined ? { settleMs } : {}),
  });
  const attempts = () => (link.of('repro.result') as { attempt: unknown }[]).map((x) => ReproAttempt.parse(x.attempt));
  const usage = () => (link.of('usage') as { records: UsageRecord[] }[]).flatMap((x) => x.records);
  return { runner, attempts, drivers, usage };
}

describe('repro: the response counts from the click (D3)', () => {
  it('a slow vision locate before the click is not the app being slow', async () => {
    // The dialog opens 300 ms after the click; locating "Edit" takes 900 ms of Rover's own time before it.
    const t = repro(300, 900);
    await t.runner.run();
    const [a] = t.attempts();
    // Before the fix: 1400 (t0 before the locate: 900 + 300, seen at the next check) and "reproduced".
    expect(a!.response?.response_ms).toBe(500);
    expect(a!.outcome).toBe('not_reproduced');
  });

  it('a fast locate measures the same as before', async () => {
    const t = repro(300, 0);
    await t.runner.run();
    expect(t.attempts()[0]!.response?.response_ms).toBe(500);
  });
});

describe('one settle rule for discovery and replay (D1/D4)', () => {
  it('the replay settles on the hands clock: a change 300 ms after the click with settle 600 reads 600, as in discovery', async () => {
    // Discovery measures this case as 600 ms (grace.test.ts, "a change by the first after-screenshot").
    // Before the fix the replay's settle was a Playwright wait outside the clock: 500 (the 250 ms check after 300).
    const t = repro(300, 0, 600);
    await t.runner.run();
    expect(t.attempts()[0]!.response?.response_ms).toBe(600);
  });

  it('the first look comes settle_ms after the input, without a second settle when the act already waited', async () => {
    const clock = { t: 0 };
    const sleeps: number[] = [];
    const h = new SharedHands({
      port: credentialHands(new FakeHands(SCREENS.list, []), []),
      graceMs: 3000,
      now: () => clock.t,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.t += ms;
      },
    });
    // The act took 1200 ms after its input (Midscene's own wait after the action): no further wait.
    clock.t = 1200;
    await h.look(600, 0);
    // The act returned 200 ms after its input: the rest of the settle time.
    clock.t = 2200;
    await h.look(600, 2000);
    expect(sleeps).toEqual([400]);
  });
});

describe('the replay locates small targets like discovery (D7)', () => {
  it('the replay asks the port for the deep pass, for the trigger and for a second click', async () => {
    const t = repro(300, 0);
    await t.runner.run();
    // Before the fix: [undefined] (aiLocate only, never deep-locate).
    expect(t.drivers[0]!.locateOpts).toEqual([{ deep: true }]);
  });

  const EDIT = { left: 130, top: 40, width: 20, height: 20 };
  function browser(rect = EDIT, crop = true) {
    const calls: string[] = [];
    const hands = new BrowserHands({
      appUrl: 'http://127.0.0.1:9/',
      persona: Persona.parse({ id: 'per_test0001', name: 'p', system_prompt: 'x' }),
      vision: {
        insight: visionEndpoint('http://127.0.0.1:9/v1'),
        locate: null,
        cost: VisionCostPolicy.parse({ crop_when_region_known: crop }),
      },
      timeouts: Timeouts.parse({ settle_ms: 0 }),
      visionCaller: {
        endpoint: visionEndpoint('http://127.0.0.1:9/v1'),
        call: async (_image, prompt) => {
          calls.push(prompt);
          // The element at (146, 52) in the screenshot: inside the first box, right of its centre (0-1000 of the crop).
          const crop = rectAround([140, 50], DEEP_LOCATE_CROP_PX, pngSize(SCREENS.list));
          const n = (v: number, from: number, size: number) => Math.round(((v - from) / size) * 1000);
          const box = [
            n(144, crop.left, crop.width),
            n(50, crop.top, crop.height),
            n(148, crop.left, crop.width),
            n(54, crop.top, crop.height),
          ];
          return { text: JSON.stringify({ bbox_2d: box }), reasoning: null, usage: { input: 10, output: 5 }, ms: 1, model: 'm' };
        },
      },
    });
    const centre: [number, number] = [rect.left + rect.width / 2, rect.top + rect.height / 2];
    // No browser: Midscene's first pass and the screenshot are fakes.
    Object.assign(hands, { agent: { aiLocate: async () => ({ center: centre, rect }) }, screenshot: async () => SCREENS.list });
    return { hands, calls };
  }
  const inside = (p: [number, number], r = EDIT) => p[0] >= r.left && p[0] <= r.left + r.width && p[1] >= r.top && p[1] <= r.top + r.height;

  it('BrowserHands.locate with deep: a target under 50 px gets the cropped second pass, inside the first box', async () => {
    const { hands, calls } = browser();
    const at = await hands.locate('Edit', { deep: true });
    expect(calls).toHaveLength(1);
    // Before: [140, 50], the first pass's centre.
    expect(at!.center).toEqual([146, 52]);
    expect(inside(at!.center)).toBe(true);
    expect(hands.stats().deepLocates).toBe(1);
  });

  it('one pass without deep, for a large target, or with vision_cost.crop_when_region_known off (as in discovery)', async () => {
    for (const [b, deep] of [
      [browser(), false],
      [browser({ left: 100, top: 40, width: 200, height: 60 }), true],
      [browser(EDIT, false), true],
    ] as const) {
      await b.hands.locate('Edit', { deep });
      expect(b.calls).toEqual([]);
    }
  });
});

describe('one typed-value rule: the act that typed it reports it (D9)', () => {
  const MSG = 'a date input reads "122026-02-05" after typing, expected "2026-12-25"';
  /** A date field that doesn't take the typed value, for a planned act and for a recorded one. */
  class WrongDate extends FakeHands implements ReplayDriver {
    private noted: string[] = [];
    constructor() {
      super(SCREENS.list, [{ after: SCREENS.list }]);
      this.locations = [{ match: 'Date', rect: { left: 130, top: 40, width: 20, height: 20 } }];
    }
    noteTypedMismatch(m: string) {
      this.noted.push(m);
    }
    takeTypedMismatches() {
      return this.noted.splice(0);
    }
    override async act(instruction: string) {
      this.noteTypedMismatch(MSG);
      return super.act(instruction);
    }
    async perform(a: ReplayAction) {
      if (a.action_type === 'Input') this.noteTypedMismatch(MSG);
    }
  }
  const hands = (port: WrongDate) => new SharedHands({ port: credentialHands(port, []), graceMs: 3000 });
  const input: ReplayAction = {
    action_type: 'Input',
    center: [140, 50],
    text: '2026-12-25',
    key: null,
    scroll: null,
    locate_prompt: 'Date',
  };

  it('a planned act and a recorded act both carry the mismatch on their result, and leave none queued', async () => {
    const port = new WrongDate();
    const h = hands(port);
    // Before the fix: the result had no typedMismatches, and the message stayed queued on the port until a reader
    // (the replay's verdict, at the end of an attempt) took it; discovery never took it.
    const planned = await h.act({ kind: 'instruction', text: 'type 2026-12-25 into Date' }, { timeoutMs: 1000 });
    expect(planned.typedMismatches).toEqual([MSG]);
    const recorded = await h.act({ kind: 'recorded', action: input, locateWithinMs: 0 }, { timeoutMs: 1000 });
    expect(recorded.typedMismatches).toEqual([MSG]);
    expect(recorded.error).toBeNull();
    expect(port.takeTypedMismatches()).toEqual([]);
  });

  it('an act that typed nothing wrong reports none', async () => {
    const h = hands(new WrongDate());
    const r = await h.act({ kind: 'scroll', direction: 'down', amount: 'page' }, { timeoutMs: 1000 });
    expect(r.typedMismatches).toEqual([]);
  });
});
