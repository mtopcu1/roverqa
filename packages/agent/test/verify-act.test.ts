// The act-outcome check (verifyAct) with a stub vision caller: every vision answer maps to one `verified` value.
// A "no" must never count as verified, and an "unclear" is neither verified nor failed.

import type { SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type Expectation, secondClickTarget, type VerifyInput, verifyAct } from '../src/explore/verify.js';
import { solidPng } from '../src/image/png.js';
import type { VisionCaller } from '../src/vision/client.js';
import { visionEndpoint } from './helpers/fixtures.js';

type Answer = 'yes' | 'no' | 'unclear';

/** A vision caller that answers every yes/no question with `answer`, and records the prompts. */
function stubVision(answer: Answer): VisionCaller & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    endpoint: visionEndpoint('http://127.0.0.1:9/v1'),
    async call(_image, prompt) {
      prompts.push(prompt);
      return {
        text: JSON.stringify({ explanation: `the model said ${answer}`, answer }),
        reasoning: null,
        usage: { input: 100, output: 10 },
        ms: 1,
        model: 'stub',
      };
    },
  };
}

const png = solidPng(8, 8, [255, 255, 255]);
const SCREEN: Expectation = { kind: 'screen', screenId: 'scr_settings1', name: 'Settings' };
const LOCAL: Expectation = { kind: 'local', what: 'a menu opens' };

function input(expect: Expectation, outcome: VerifyInput['outcome']): VerifyInput {
  return {
    instruction: 'click the Settings button',
    outcome,
    retried: false,
    expect,
    afterScreenId: 'scr_other0001',
    afterPng: png,
    changedBox: null,
  };
}

describe('verifyAct: the vision answer decides `verified`', () => {
  const cases: [string, Expectation, VerifyInput['outcome']][] = [
    ['an expected screen that was not identified', SCREEN, 'exit'],
    ['an expected change in place that led to another screen', LOCAL, 'exit'],
  ];
  const want: [Answer, boolean | null][] = [
    ['yes', true],
    ['no', false],
    ['unclear', null],
  ];
  for (const [name, expectation, outcome] of cases) {
    for (const [answer, verified] of want) {
      it(`${name}: vision "${answer}" → verified ${verified}`, async () => {
        const vision = stubVision(answer);
        const r = await verifyAct(vision, input(expectation, outcome));
        expect(vision.prompts).toHaveLength(1);
        expect(r.verification).toMatchObject({ verified, method: 'vision' });
        expect(r.vision).toEqual({ usage: { input: 100, output: 10 }, ms: 1 });
      });
    }
  }

  it('a vision "no" on an expected screen says which screen was expected', async () => {
    const r = await verifyAct(stubVision('no'), input(SCREEN, 'exit'));
    expect(r.verification.note).toBe('expected Settings: the model said no');
  });

  it('without a vision caller nothing is verified either way', async () => {
    for (const e of [SCREEN, LOCAL]) {
      const r = await verifyAct(null, input(e, 'exit'));
      expect(r.verification).toMatchObject({ verified: null, method: 'none' });
    }
  });
});

describe('secondClickTarget: did the retry hit the element of the first try?', () => {
  type Rect = { left: number; top: number; width: number; height: number };
  const sub = (rect: Rect | null, kind: SubStep['kind'] = 'action', status: SubStep['status'] = 'finished') =>
    ({ kind, status, rect }) as unknown as SubStep;
  /** A 2×2 element centred on (x, y). */
  const dot = (x: number, y: number): Rect => ({ left: x - 1, top: y - 1, width: 2, height: 2 });
  const button: Rect = { left: 100, top: 100, width: 20, height: 20 };

  it('counts a retry whose centre lies in the first element, with a 4 px margin', () => {
    for (const [x, y] of [
      [96, 110],
      [124, 110],
      [110, 96],
      [110, 124],
    ] as const)
      expect(secondClickTarget([sub(button)], [sub(dot(x, y))]), `${x},${y}`).toBe(true);
    for (const [x, y] of [
      [95.5, 110],
      [124.5, 110],
      [110, 95.5],
      [110, 124.5],
    ] as const)
      expect(secondClickTarget([sub(button)], [sub(dot(x, y))]), `${x},${y}`).toBe(false);
  });

  it('also counts a retry on a larger element around the first one', () => {
    expect(secondClickTarget([sub(dot(110, 110))], [sub({ left: 50, top: 50, width: 200, height: 200 })])).toBe(true);
  });

  it('compares the last finished pointer action of each try, and needs both', () => {
    const far = { left: 600, top: 600, width: 20, height: 20 };
    // Newest first: a locate, a failed action and an action without an element are skipped; the first action counts.
    const firstTry = [sub(button), sub(null), sub(far, 'action', 'failed'), sub(far, 'locate')];
    expect(secondClickTarget(firstTry, [sub(button)])).toBe(true);
    expect(secondClickTarget([sub(button)], [sub(null)])).toBe(false);
    expect(secondClickTarget([], [sub(button)])).toBe(false);
  });
});
