// Discovery and replay measure a response the same way (hands/): from the input, never from before Rover's own
// work (a vision locate, the settle wait). A fake clock that the sleeps advance, and a fake vision caller for the
// locate passes.
import { Persona, type ReplayAction, Timeouts, VisionCostPolicy } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { DEEP_LOCATE_CROP_PX } from '../src/hands/deep-locate.js';
import { BrowserHands, type ReplayDriver, SharedHands } from '../src/hands/index.js';
import { pngSize, rectAround } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import { FakeHands, SCREENS, visionEndpoint } from './helpers/fixtures.js';

describe('one settle rule for discovery and replay (D1/D4)', () => {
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
