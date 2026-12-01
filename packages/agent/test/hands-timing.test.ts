// Discovery and replay measure a response the same way (hands/): from the input, never from before Rover's own
// work (a vision locate, the settle wait). A fake clock that the sleeps and a slow fake locate advance, a fake screen
// that changes a given time after the click, and a mocked vision endpoint for the repro's checks.
import { type JobAssignment, ReproAttempt, type ReproStep } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ReplayDriver, SharedHands } from '../src/hands/index.js';
import { perceptualHash } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import { ReproRunner } from '../src/repro/runner.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision(() => JSON.stringify({ answer: 'yes', explanation: 'checked' })).start();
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
  constructor(
    private readonly delay: number,
    private readonly locateMs: number,
    private readonly clock: { t: number },
  ) {
    super(SCREENS.list, []);
    this.locations = [{ match: 'Edit', rect: { left: 130, top: 40, width: 20, height: 20 } }];
  }
  override async locate(prompt: string) {
    this.clock.t += this.locateMs;
    return super.locate(prompt);
  }
  async perform(): Promise<void> {
    this.clickedAt.push(this.clock.t);
    this.opensAt = this.clock.t + this.delay;
  }
  override async screenshot(): Promise<Buffer> {
    if (this.opensAt !== null && this.clock.t >= this.opensAt) this.current = SCREENS.dialog;
    return this.current;
  }
}

function repro(delay: number, locateMs: number, settleMs?: number) {
  const clock = { t: 0 };
  const link = new FakeLink();
  const a = assignment('http://127.0.0.1:9/v1');
  const asg: JobAssignment = {
    ...a,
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
  return { runner, attempts, drivers };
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
