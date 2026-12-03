// The symptom checks on their own: which frames an answer says it was asked of, and which part of the screen before
// the trigger goes with a "yes" (the same region when it fits on that screen, the whole screen when it does not).
import type { Rect } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { imageRefFor, pngSize, solidPng } from '../src/image/png.js';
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

/** A "yes" on the crop of REGION (the legacy crop-first order), compared with `before` when given. */
const yesOnCrop = (vision: VisionCaller, before: ReturnType<typeof frame> | null = null) =>
  checkSymptomOn(vision, after.png, after.ref, QUESTION, REGION, before);

describe('a static symptom, crop first', () => {
  it('the answer on the crop says it was asked of the screenshot', async () => {
    const r = await yesOnCrop(answers('yes'));
    expect(r.check.image.crop_of).toEqual({ sha256: after.ref.sha256, rect: REGION });
    expect(r.calls.map((c) => c.asked)).toEqual([{ question: QUESTION, frames: [{ png: after.png, ref: after.ref }] }]);
  });

  it('a yes that the screen before did not show stays a yes, with the same region of that screen as evidence', async () => {
    const before = frame(400, 300, 90);
    const r = await yesOnCrop(answers('yes', 'no'), before);
    expect(r.check.answer).toBe('yes');
    expect(r.alreadyVisible).toBe(false);
    expect(r.check.explanation).toBe('seen (not visible before the trigger)');
    expect(r.check.before_image?.crop_of).toEqual({ sha256: before.ref.sha256, rect: REGION });
    expect(pngSize(r.beforePng!)).toEqual({ width: 100, height: 100 });
    expect(r.calls[1]!.asked).toEqual({ question: QUESTION, frames: [before] });
  });

  it('a yes that the screen before showed too becomes unclear', async () => {
    const r = await yesOnCrop(answers('yes', 'yes'), frame(400, 300, 90));
    expect(r.check.answer).toBe('unclear');
    expect(r.alreadyVisible).toBe(true);
    expect(r.check.explanation).toBe('Already visible before the trigger, so the trigger did not cause it: seen');
  });

  it.each([
    ['ends exactly at its edges', 300, 200, true],
    ['is narrower than the region reaches', 299, 300, false],
    ['is shorter than the region reaches', 400, 199, false],
  ])('the screen before that %s', async (_name, width, height, cropped) => {
    const before = frame(width, height, 90);
    const r = await yesOnCrop(answers('yes', 'no'), before);
    if (cropped) expect(r.check.before_image?.crop_of).toEqual({ sha256: before.ref.sha256, rect: REGION });
    else expect(r.check.before_image).toEqual(before.ref);
    expect(r.beforePng!.equals(before.png)).toBe(!cropped);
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
