// The settle result (hands/, SharedHands.settle, waitForQuiet): after the first reaction, the screen must stay still
// for a quiet window (500 ms by default) before the act counts as settled; still changing at the end of the grace
// period is "not settled". The grace-period timing (response_ms, grace_used) is unchanged. A fake clock, and a fake
// app whose screen follows a schedule on that clock.
import { describe, expect, it } from 'vitest';
import { SETTLE_QUIET_MS, SharedHands, waitForQuiet } from '../src/hands/index.js';
import { ActPipeline, type CapturedShot } from '../src/host/act.js';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { imageRefFor } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import type { VisionCaller } from '../src/vision/client.js';
import { FakeHands, SCREENS, sessionContext } from './helpers/fixtures.js';

const FRAMES = [SCREENS.list, SCREENS.detail, SCREENS.dialog, SCREENS.listNoise];

/** After the act, the screen shows `FRAMES[i]` from `schedule[i]` ms on (on the fake clock). */
class Scheduled extends FakeHands {
  actedAt: number | null = null;
  constructor(
    private readonly clock: { t: number },
    private readonly schedule: number[],
  ) {
    super(SCREENS.list, [{ after: SCREENS.list }, { after: SCREENS.list }]);
  }
  override async act(instruction: string) {
    const out = await super.act(instruction);
    this.actedAt = this.clock.t;
    return out;
  }
  override async screenshot(): Promise<Buffer> {
    if (this.actedAt === null) return SCREENS.list;
    const since = this.clock.t - this.actedAt;
    const i = this.schedule.findLastIndex((at) => since >= at);
    return i < 0 ? SCREENS.list : FRAMES[(i + 1) % FRAMES.length]!;
  }
}

function pipeline(schedule: number[], graceMs = 3000) {
  const clock = { t: 0 };
  const hands = new Scheduled(clock, schedule);
  const shot = async (): Promise<Shot> => {
    const png = await hands.screenshot();
    return { png, ref: imageRefFor(png, { masked: false }) };
  };
  const capture = async (): Promise<CapturedShot> => ({ ...(await shot()), ms: 1 });
  const steps = new StepRecorder(sessionContext());
  const p = new ActPipeline({
    hands: credentialHands(hands, []),
    vision: {
      endpoint: { id: null, name: 'unused' } as unknown as VisionCaller['endpoint'],
      call: async () => Promise.reject(new Error('none')),
    },
    timeouts: { act_ms: 1_000, settle_ms: 0, grace_ms: graceMs, slow_response_ms: 1000 },
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    steps,
    capture,
    peek: shot,
    store: () => {},
    planShots: async (_draft, _mapped, refHash) => ({ passed: [], refHash }),
  });
  const run = async () => p.run(steps.begin(null), { instruction: 'click Save', browser: null, replay: null }, await capture());
  return { run };
}

describe('waitForQuiet', () => {
  /** Frames by time: a new frame at each listed moment. */
  function screen(changes: number[]) {
    const clock = { t: 0 };
    return {
      clock,
      o: {
        now: () => clock.t,
        sleep: async (ms: number) => {
          clock.t += ms;
        },
        frame: async () => changes.filter((at) => clock.t >= at).length,
        differ: (a: number, b: number) => a !== b,
      },
    };
  }

  it('settled: the last change, once nothing changed for the quiet window', async () => {
    const { clock, o } = screen([0, 250, 500]);
    const r = await waitForQuiet({ ...o, last: 1, lastAt: 0, deadline: 3000, quietMs: 500, checkMs: 250 });
    expect(r).toEqual({ settled: true, frame: 3, at: 500 });
    expect(clock.t).toBe(1000);
  });

  it('not settled: still changing at the deadline', async () => {
    const changes = Array.from({ length: 20 }, (_, i) => i * 250);
    const { o } = screen(changes);
    const r = await waitForQuiet({ ...o, last: 1, lastAt: 0, deadline: 3000, quietMs: 500, checkMs: 250 });
    expect(r.settled).toBe(false);
    expect(r.at).toBe(3000);
  });
});

describe('the settle result of an act', () => {
  it('a dialog that opens at once and stays: settled, first reaction = settled = the first look', async () => {
    const r = await pipeline([0]).run();
    expect(r.response?.reaction).toBe('immediate');
    expect(r.settle).toMatchObject({ result: 'settled', firstReactionMs: 0, settledMs: 0, quietMs: SETTLE_QUIET_MS });
  });

  it('a page that renders in two parts: first reaction at the first, settled at the second', async () => {
    // First change at 750 ms (grace poll every 250 ms), the rest of the page at 1000 ms, then still.
    const r = await pipeline([750, 1000]).run();
    expect(r.response).toMatchObject({ reaction: 'within_grace', response_ms: 750 });
    expect(r.settle).toMatchObject({ result: 'settled', firstReactionMs: 750, settledMs: 1000 });
    expect(r.settle.frame.png.equals(SCREENS.dialog)).toBe(true);
  });

  it('an animation that never stops within the grace period: not settled', async () => {
    const r = await pipeline(Array.from({ length: 40 }, (_, i) => 250 + i * 250)).run();
    expect(r.response).toMatchObject({ reaction: 'within_grace', response_ms: 250 });
    expect(r.settle.result).toBe('not_settled');
    expect(r.settle.firstReactionMs).toBe(250);
  });

  it('nothing changes (both tries): no reaction', async () => {
    const r = await pipeline([]).run();
    expect(r.retried).toBe(true);
    expect(r.change).toBe('none');
    expect(r.settle).toMatchObject({ result: 'no_reaction', firstReactionMs: null });
  });

  it('SharedHands.settle without a reaction takes no frames', async () => {
    const hands = new FakeHands(SCREENS.list, []);
    const h = new SharedHands({ port: credentialHands(hands, []), graceMs: 3000, now: () => 0, sleep: async () => {} });
    const after = { png: SCREENS.list, ref: imageRefFor(SCREENS.list) };
    const s = await h.settle({ zero: 0, after, afterAt: 40, reacted: false, deadline: 3000 });
    expect(s).toMatchObject({ result: 'no_reaction', firstReactionMs: null, settledMs: 40 });
  });
});
