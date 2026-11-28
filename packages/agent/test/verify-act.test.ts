// The act-outcome check (verifyAct) with a stub vision caller: every vision answer maps to one `verified` value.
// A "no" must never count as verified, and an "unclear" is neither verified nor failed.
import { describe, expect, it } from 'vitest';
import { type Expectation, type VerifyInput, verifyAct } from '../src/explore/verify.js';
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
