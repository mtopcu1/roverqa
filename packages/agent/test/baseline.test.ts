// The baseline frame (hands/baseline.ts): a second before-frame on a newly reached screen, the first kept for the
// act's fact. Fake frames on a fake clock.
import { describe, expect, it } from 'vitest';
import { Baseline, baselineMsFromEnv, DEFAULT_BASELINE_MS } from '../src/hands/baseline.js';
import type { Shot } from '../src/hands/index.js';
import { imageRefFor } from '../src/image/png.js';
import { SCREENS } from './helpers/fixtures.js';

const shot = (png: Buffer): Shot => ({ png, ref: imageRefFor(png) });

function make(ms = 300, stopped = false) {
  const clock = { t: 0 };
  const b = new Baseline({
    ms,
    now: () => clock.t,
    sleep: async (n) => {
      clock.t += n;
    },
    stopped: () => stopped,
  });
  return { b, clock };
}

describe('baselineMsFromEnv', () => {
  it.each([
    [undefined, DEFAULT_BASELINE_MS],
    ['', DEFAULT_BASELINE_MS],
    ['0', 0],
    ['150', 150],
    [' 450 ', 450],
    ['5000', 5000],
    ['5001', DEFAULT_BASELINE_MS],
    ['-1', DEFAULT_BASELINE_MS],
    ['1.5', DEFAULT_BASELINE_MS],
    ['soon', DEFAULT_BASELINE_MS],
  ])('%j → %d', (raw, ms) => {
    expect(baselineMsFromEnv(raw === undefined ? {} : { ROVERQA_BASELINE_MS: raw })).toBe(ms);
  });
});

describe('Baseline', () => {
  it('on a new screen: waits, takes the before frame again, and keeps the first for that act only', async () => {
    const { b, clock } = make();
    const first = shot(SCREENS.list);
    const second = shot(SCREENS.listNoise);
    let taken = 0;
    const before = await b.before(
      first,
      async () => {
        taken++;
        return second;
      },
      false,
    );
    expect([before, taken, clock.t]).toEqual([second, 1, 300]);
    expect(b.take('another')).toBeNull();
    // Taken once: the act it belonged to has had its fact.
    expect(b.take(second.ref.sha256)).toBeNull();
    await b.before(first, async () => second, true);
    // The same screen as the last act's: no wait, no baseline.
    expect(clock.t).toBe(300);
  });

  it('hands the baseline to the fact of its own before frame, with the measured delay', async () => {
    const { b, clock } = make();
    const second = shot(SCREENS.listNoise);
    const later = async () => {
      clock.t += 40;
      return second;
    };
    await b.before(shot(SCREENS.list), later, false);
    expect(b.take(second.ref.sha256)).toMatchObject({ shot: shot(SCREENS.list), store: true, delayMs: 340 });
  });

  it('again on the next new screen; never when off or stopped', async () => {
    const { b, clock } = make();
    await b.before(shot(SCREENS.list), async () => shot(SCREENS.list), true);
    const d = shot(SCREENS.detail);
    await b.before(d, async () => d, true);
    expect(clock.t).toBe(600);
    expect(b.take(d.ref.sha256)).toMatchObject({ store: false, delayMs: 300 });
    for (const off of [make(0), make(300, true)]) {
      const s = shot(SCREENS.list);
      expect(await off.b.before(s, async () => shot(SCREENS.detail), false)).toBe(s);
      expect([off.clock.t, off.b.take(s.ref.sha256)]).toEqual([0, null]);
    }
  });
});
