// One "same screen" rule (hands/, SAME_SCREEN_PHASH_DISTANCE): discovery's navigation check, its exit check and the
// replay's screen check all call two screenshots the same screen up to the same dHash distance. Images built to an
// exact distance: a 9×8 grid of grey cells whose left-brighter-than-right pairs are the hash's bits.
import { describe, expect, it } from 'vitest';
import { classifyChange, type PixelDiff } from '../src/explore/diff.js';
import { SAME_SCREEN_PHASH_DISTANCE, SharedHands, sameScreen } from '../src/hands/index.js';
import { Observer } from '../src/host/observer.js';
import { StepRecorder } from '../src/host/steps.js';
import { hammingDistance, perceptualHash, solidPng } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import type { VisionCaller } from '../src/vision/client.js';
import { FakeHands, FakeLink, sessionContext } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION } from './helpers/mock-vision.js';

/** A 90×80 screenshot whose dHash has its first `bits` bits set: `bits` away from `screen(0)`. */
function screen(bits: number): Buffer {
  const boxes = [];
  for (let row = 0; row < 8; row++) {
    let v = 200;
    for (let col = 0; col < 9; col++) {
      boxes.push({ rect: { left: col * 10, top: row * 10, width: 10, height: 10 }, rgb: [v, v, v] as [number, number, number] });
      if (col < 8 && row * 8 + col < bits) v -= 20;
    }
  }
  return solidPng(90, 80, [200, 200, 200], boxes);
}

describe('one "same screen" distance (D13)', () => {
  it('the test screens sit at the distance they claim', () => {
    for (const n of [11, 12, 13]) expect(hammingDistance(perceptualHash(screen(0)), perceptualHash(screen(n)))).toBe(n);
  });

  it('is 12, the replay distance (the most screenshots of one screen seen apart in live runs)', () => {
    expect(SAME_SCREEN_PHASH_DISTANCE).toBe(12);
  });

  it('discovery: a plan screenshot 11 away is the same screen, 13 away is a new one', async () => {
    const ctx = sessionContext();
    const vision = {
      calls: 0,
      endpoint: { id: null, name: 'test' } as unknown as VisionCaller['endpoint'],
      async call() {
        vision.calls++;
        return { text: JSON.stringify(CANNED_DESCRIPTION), reasoning: null, usage: { input: 1, output: 1 }, ms: 1, model: 'm' };
      },
    };
    const steps = new StepRecorder(ctx);
    const observer = new Observer({
      ctx,
      vision,
      link: new FakeLink({ 'screen.identify': memoryMatcher().identify }),
      steps,
      controlFailed: () => 'offline',
    });
    const plan = (png: Buffer) => ({ substeps: [], planShots: new Map([[0, png]]), tokens: { input: 0, output: 0, calls: 0 } });
    const ref = perceptualHash(screen(0));
    await observer.planShots(steps.begin(null), plan(screen(11)), ref, 0);
    // Before the fix: 1 (navigation above 10).
    expect(vision.calls).toBe(0);
    await observer.planShots(steps.begin(null), plan(screen(13)), ref, 0);
    expect(vision.calls).toBe(1);
  });

  it('discovery: a change 12 away that covers little of the screen is local, 13 away replaced it', () => {
    const d = (phashDistance: number): PixelDiff => ({
      changedPixels: 500,
      share: 0.1,
      box: { left: 10, top: 10, width: 40, height: 20 },
      phashDistance,
      sizeMismatch: false,
    });
    // Before the fix: 'major' (replaced at 12 and above).
    expect(classifyChange(d(12))).toBe('local');
    expect(classifyChange(d(13))).toBe('major');
  });

  it('replay: the screen 12 away is the recorded one, 13 away is not (the trigger and step checks)', async () => {
    const port = new FakeHands(screen(12), []);
    const h = new SharedHands({ port: credentialHands(port, []), graceMs: 0, now: () => 0, sleep: async () => {} });
    const want = perceptualHash(screen(0));
    expect(sameScreen((await h.waitForScreen(null, want)).png, want)).toBe(true);
    expect(sameScreen(screen(13), want)).toBe(false);
  });
});
