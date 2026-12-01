// The response probe both callers share (hands/): the input moment of an act from its dump, and the grace poll that
// watches the screen until it changes. Direct tests, so moving them behind the hands interface changes nothing.
import { GRACE_CHECK_MS, type SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { inputMoment, watchForChange } from '../src/hands/index.js';

const T0 = Date.parse('2026-11-25T12:00:00.000Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();

function sub(kind: SubStep['kind'], startMs: number, durationMs: number, status: SubStep['status'] = 'finished'): SubStep {
  return {
    index: 0,
    kind,
    status,
    started_at: at(startMs),
    duration_ms: durationMs,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: null,
    center: null,
    rect: null,
    action_type: kind === 'action' ? 'Tap' : null,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
  };
}
const outcome = (substeps: SubStep[]) => ({ mapped: { substeps, planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } } });

describe('inputMoment', () => {
  it('an act without a timed action counts from its return', () => {
    expect(inputMoment(outcome([]), 1000, 5000)).toBe(5000);
    expect(inputMoment(outcome([sub('plan', 0, 800)]), 1000, 5000)).toBe(5000);
  });

  it('the last finished action starts the end of the dump earlier than the act returned', () => {
    // plan 0-800, click at 900 for 100 ms, then Midscene waits until 1500 (a later sub-step ends there).
    const subs = [sub('plan', 0, 800), sub('action', 900, 100), sub('plan', 1000, 500)];
    // From the click to the end of the dump: 600 ms. The act returned at 5000 on the caller's clock.
    expect(inputMoment(outcome(subs), 1000, 5000)).toBe(4400);
  });

  it('uses the last finished action, not a failed one after it', () => {
    const subs = [sub('action', 0, 100), sub('action', 400, 50, 'failed')];
    // End of the dump: 450; from the finished click at 0 that is 450 ms.
    expect(inputMoment(outcome(subs), 1000, 5000)).toBe(4550);
  });

  it('is clamped to the act: never before it started, never after it returned', () => {
    // The dump says 3000 ms from the click to its end, but the act only took 1000 ms on the caller's clock.
    expect(inputMoment(outcome([sub('action', 0, 3000)]), 4000, 5000)).toBe(4000);
    expect(inputMoment(outcome([sub('action', 0, 0)]), 4000, 5000)).toBe(5000);
  });

  it('an action without a parseable start counts from the return', () => {
    const bad = { ...sub('action', 0, 100), started_at: 'not a time' };
    expect(inputMoment(outcome([bad]), 1000, 5000)).toBe(5000);
  });
});

/** A fake clock that the sleeps advance, and a screen that changes at given times. */
function screen(changesAt: number | null, start = 0) {
  const clock = { t: start };
  const looks: number[] = [];
  const sleeps: number[] = [];
  return {
    clock,
    looks,
    sleeps,
    opts: {
      now: () => clock.t,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock.t += ms;
      },
      frame: async () => {
        looks.push(clock.t);
        return { at: clock.t, changed: changesAt !== null && clock.t >= changesAt };
      },
      changed: (f: { changed: boolean }) => f.changed,
    },
  };
}

describe('watchForChange', () => {
  it('lookFirst: a screen that already changed answers at once, counted from zero', async () => {
    const s = screen(0, 700);
    const r = await watchForChange({ ...s.opts, zero: 100, windowStart: 700, graceMs: 3000, checkMs: 250, lookFirst: true });
    expect(s.looks).toEqual([700]);
    expect(r).toEqual({ changed: { at: 700, changed: true }, quiet: null, responseMs: 600 });
  });

  it('without lookFirst it waits one check first; the last unchanged frame is the quiet one', async () => {
    const s = screen(1500, 600);
    const r = await watchForChange({ ...s.opts, zero: 0, windowStart: 600, graceMs: 3000, checkMs: 250, lookFirst: false });
    expect(s.looks).toEqual([850, 1100, 1350, 1600]);
    expect(r.responseMs).toBe(1600);
    expect(r.quiet).toEqual({ at: 1350, changed: false });
    expect(r.changed).toEqual({ at: 1600, changed: true });
  });

  it('no change: looks until the grace period from windowStart has passed, the last wait cut to fit', async () => {
    const s = screen(null, 0);
    const r = await watchForChange({ ...s.opts, zero: 0, windowStart: 0, graceMs: 1000, checkMs: 300, lookFirst: true });
    expect(s.looks).toEqual([0, 300, 600, 900, 1000]);
    expect(s.sleeps).toEqual([300, 300, 300, 100]);
    expect(r).toEqual({ changed: null, quiet: { at: 1000, changed: false }, responseMs: null });
  });

  it('the grace period runs from windowStart, response times from zero', async () => {
    // The input at 0, Rover's own work until 2000: the app still gets the whole grace period after that.
    const s = screen(2600, 2000);
    const r = await watchForChange({ ...s.opts, zero: 0, windowStart: 2000, graceMs: 1000, checkMs: 250, lookFirst: false });
    expect(r.responseMs).toBe(2750);
    expect(s.looks.at(-1)).toBe(2750);
  });

  it('checks every GRACE_CHECK_MS by default', async () => {
    const s = screen(null, 0);
    await watchForChange({ ...s.opts, zero: 0, windowStart: 0, graceMs: GRACE_CHECK_MS * 2, lookFirst: false });
    expect(s.sleeps).toEqual([GRACE_CHECK_MS, GRACE_CHECK_MS]);
  });

  it('no grace period: lookFirst looks once, without it nothing is looked at', async () => {
    const once = screen(null, 0);
    expect(await watchForChange({ ...once.opts, zero: 0, windowStart: 0, graceMs: 0, checkMs: 250, lookFirst: true })).toEqual({
      changed: null,
      quiet: { at: 0, changed: false },
      responseMs: null,
    });
    expect(once.looks).toEqual([0]);
    const none = screen(null, 0);
    expect(await watchForChange({ ...none.opts, zero: 0, windowStart: 0, graceMs: 0, checkMs: 250, lookFirst: false })).toEqual({
      changed: null,
      quiet: null,
      responseMs: null,
    });
    expect(none.looks).toEqual([]);
  });

  it('a clock that ran backwards still gives no negative response time', async () => {
    const s = screen(0, 50);
    const r = await watchForChange({ ...s.opts, zero: 100, windowStart: 100, graceMs: 1000, checkMs: 250, lookFirst: true });
    expect(r.responseMs).toBe(0);
  });
});
