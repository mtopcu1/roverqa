// The symptom checks on their own: which frames an answer says it was asked of, and which part of the screen before
// the trigger a replay attaches to a "yes" without asking about it (the same region when it fits on that screen, the
// whole screen when it does not).
import type { Rect } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { imageRefFor, solidPng } from '../src/image/png.js';
import { checkChangeOn, checkSymptomOn, withBefore } from '../src/repro/gate.js';
import type { VisionCaller } from '../src/vision/client.js';

/** A vision service that gives these answers in order. */
function answers(...list: ('yes' | 'no')[]): VisionCaller {
  return {
    call: async () => ({
      text: JSON.stringify({ answer: list.shift() ?? 'no', explanation: 'seen' }),
      usage: { input: 1, output: 1 },
      ms: 1,
      model: 'mock',
    }),
  } as unknown as VisionCaller;
}

const frame = (width: number, height: number, grey = 200) => {
  const png = solidPng(width, height, [grey, grey, grey]);
  return { png, ref: imageRefFor(png) };
};

const QUESTION = 'Is an error shown?';
const REGION: Rect = { left: 200, top: 100, width: 100, height: 100 };
const after = frame(400, 300);

/** The question on the crop of REGION first (the legacy crop-first order). */
const yesOnCrop = (vision: VisionCaller) => checkSymptomOn(vision, after.png, after.ref, QUESTION, REGION);

describe('a static symptom, crop first', () => {
  it('the answer on the crop says it was asked of the screenshot', async () => {
    const r = await yesOnCrop(answers('yes'));
    expect(r.check.image.crop_of).toEqual({ sha256: after.ref.sha256, rect: REGION });
    expect(r.calls.map((c) => c.asked)).toEqual([{ question: QUESTION, frames: [{ png: after.png, ref: after.ref }] }]);
    expect(r).toMatchObject({ crops: 1, cropFallbacks: 0 });
  });

  it('a crop that does not show it is asked once more on the whole screenshot, and that answer stands', async () => {
    const r = await yesOnCrop(answers('no', 'yes'));
    expect(r.check).toMatchObject({ answer: 'yes', image: after.ref });
    expect(r.calls).toHaveLength(2);
    expect(r).toMatchObject({ crops: 1, cropFallbacks: 1 });
    expect(r.check.before_image).toBeUndefined();
  });

  it('with the decision on the full screenshot the region is not used: one question, no crop', async () => {
    const r = await checkSymptomOn(answers('yes'), after.png, after.ref, QUESTION, REGION, { decisionOnFull: true });
    expect(r.check).toMatchObject({ answer: 'yes', image: after.ref });
    expect(r.calls).toHaveLength(1);
    expect(r).toMatchObject({ crops: 0, cropFallbacks: 0 });
  });
});

describe('the screen before, attached without asking', () => {
  it('only a yes gets it', async () => {
    const no = await yesOnCrop(answers('no', 'no'));
    expect(withBefore(no, frame(400, 300, 90))).toBe(no);
    const yes = await yesOnCrop(answers('yes'));
    expect(withBefore(yes, null)).toBe(yes);
  });

  it.each([
    ['ends exactly at its edges', 300, 200, true],
    ['is narrower than the region reaches', 299, 300, false],
    ['is shorter than the region reaches', 400, 199, false],
  ])('the screen before that %s', async (_name, width, height, cropped) => {
    const before = frame(width, height, 90);
    const r = withBefore(await yesOnCrop(answers('yes')), before);
    if (cropped) expect(r.check.before_image?.crop_of).toEqual({ sha256: before.ref.sha256, rect: REGION });
    else expect(r.check.before_image).toEqual(before.ref);
    expect(r.beforePng!.equals(before.png)).toBe(!cropped);
    expect(r.calls).toHaveLength(1);
  });

  it('a yes on the whole screenshot gets the whole screen before', async () => {
    const before = frame(400, 300, 90);
    const r = withBefore(await checkSymptomOn(answers('yes'), after.png, after.ref, QUESTION, null), before);
    expect(r.check.before_image).toEqual(before.ref);
    expect(r.beforePng).toBe(before.png);
  });
});

describe('a change symptom', () => {
  it('is one question, asked of the screen before and the screen after', async () => {
    const before = frame(400, 300, 90);
    const r = await checkChangeOn(answers('yes'), after, before, QUESTION);
    expect(r.check).toMatchObject({ answer: 'yes', kind: 'change', image: after.ref, before_image: before.ref });
    expect(r.calls.map((c) => c.asked)).toEqual([{ question: QUESTION, frames: [before, after] }]);
  });
});
