// Repro screenshots are masked like session screenshots: a credential typed during an attempt (a replayed recorded
// Input, or an AI step) is blurred in every image the attempt uploads or sends to the vision model.
import type { JobAssignment, Rect, ReproStep, SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { decodePng, perceptualHash, solidPng } from '../src/image/png.js';
import { maskedHands } from '../src/masking/index.js';
import { type ReplayDriver, substituteCredentials } from '../src/repro/replay.js';
import { ReproRunner } from '../src/repro/runner.js';
import type { ActOutcome } from '../src/runtime/hands.js';
import type { VisionCaller } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink } from './helpers/fixtures.js';

// A sign-in form: "typed" glyphs are dark bars inside the field; a submit button below it.
const FIELD: Rect = { left: 60, top: 60, width: 200, height: 28 };
const BUTTON: Rect = { left: 60, top: 120, width: 90, height: 30 };
const form = (typed: number, error = false) =>
  solidPng(
    320,
    180,
    [250, 250, 250],
    [
      { rect: { left: 0, top: 0, width: 320, height: 30 }, rgb: [40, 60, 120] },
      { rect: FIELD, rgb: [235, 235, 235] },
      ...Array.from({ length: typed }, (_, i) => ({
        rect: { left: FIELD.left + 6 + i * 9, top: FIELD.top + 7, width: 5, height: 14 },
        rgb: [20, 20, 20] as [number, number, number],
      })),
      { rect: BUTTON, rgb: [40, 160, 90] },
      ...(error ? [{ rect: { left: 180, top: 120, width: 120, height: 30 }, rgb: [200, 40, 40] as [number, number, number] }] : []),
    ],
  );
const EMPTY = form(0);
const TYPED = form(12);
/** After submit: the form is still there (typed), with an error banner: the symptom. */
const ERROR = form(12, true);
const inner = { left: FIELD.left + 4, top: FIELD.top + 6, width: FIELD.width - 8, height: FIELD.height - 12 };

/** Max per-channel spread in a rect: ~0 for a blurred field, large where glyphs show. */
function spread(png: Buffer, r: Rect): number {
  const img = decodePng(png);
  let lo = 255;
  let hi = 0;
  for (let y = r.top; y < r.top + r.height; y++)
    for (let x = r.left; x < r.left + r.width; x++) {
      const v = img.data[(y * img.width + x) * 4]!;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  return hi - lo;
}

const typeStep = (actions: boolean): ReproStep => ({
  instruction: 'Type {{cred:demo-user}} into the password field',
  role: 'preamble',
  transition_id: null,
  expected_screen_id: null,
  trigger: false,
  actions: actions
    ? [{ action_type: 'Input', center: [160, 74], text: '{{cred:demo-user}}', key: null, scroll: null, locate_prompt: 'password field' }]
    : [],
  expected_phash: perceptualHash(TYPED),
});
const submit: ReproStep = {
  instruction: 'click Sign in',
  transition_id: null,
  expected_screen_id: null,
  trigger: true,
  actions: [{ action_type: 'Tap', center: [105, 135], text: null, key: null, scroll: null, locate_prompt: 'Sign in button' }],
  expected_phash: null,
};

function sub(index: number, over: Partial<SubStep>): SubStep {
  return {
    index,
    kind: 'action',
    status: 'finished',
    started_at: '2026-11-24T12:00:00.000Z',
    duration_ms: 5,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: null,
    center: null,
    rect: null,
    action_type: null,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
    ...over,
  };
}

/** The sign-in form: recorded Inputs type into the field, the AI step types too (with a Midscene dump), Tap submits. */
class FormDriver extends FakeHands implements ReplayDriver {
  constructor() {
    super(EMPTY);
    this.locations = [
      { match: 'password field', rect: FIELD },
      { match: 'Sign in', rect: BUTTON },
    ];
  }
  override async act(instruction: string): Promise<ActOutcome> {
    this.acts.push(instruction);
    this.current = TYPED;
    return {
      status: 'ok',
      summary: null,
      error: null,
      ms: 5,
      mapped: {
        substeps: [
          sub(0, { kind: 'locate', locate_prompt: 'password field', rect: FIELD, center: [160, 74] }),
          sub(1, { action_type: 'Input', locate_prompt: 'password field', typed_text: '{{cred:demo-user}}' }),
        ],
        planShots: new Map(),
        tokens: { input: 0, output: 0, calls: 0 },
      },
    };
  }
  async perform(a: Parameters<ReplayDriver['perform']>[0], creds: Parameters<ReplayDriver['perform']>[1]): Promise<void> {
    if (a.action_type === 'Input' && substituteCredentials(a.text ?? '', creds)) this.current = TYPED;
    if (a.action_type === 'Tap') this.current = ERROR;
  }
}

function setup(path: ReproStep[]) {
  const link = new FakeLink();
  const seen: Buffer[] = [];
  const vision: VisionCaller = {
    endpoint: assignment('http://127.0.0.1:9/v1').vision.insight,
    async call(img) {
      seen.push(img);
      return {
        text: '{"answer":"yes","explanation":"an error banner"}',
        reasoning: null,
        usage: { input: 1, output: 1 },
        ms: 1,
        model: 'm',
      };
    },
  };
  const a = assignment('http://127.0.0.1:9/v1');
  const plan: JobAssignment = {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: {
      finding_id: 'fnd_test0001',
      path,
      symptom_check: 'Does an error banner show?',
      crop_hint: null,
      attempts: 1,
      purpose: 'confirm',
      hypothesis_id: null,
      reset: { url: null, command: null },
      title: 't',
      expected: 'e',
      actual: 'a',
      reported_steps: 's',
    },
  };
  let t = 0;
  const runner = new ReproRunner({
    assignment: plan,
    link,
    agentId: 'agt_mock0001',
    vision,
    makeHands: async () => new FormDriver(),
    resetApp: async () => {},
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
  });
  return { runner, link, seen };
}

describe('repro screenshots are masked', () => {
  for (const [name, actions] of [
    ['a replayed recorded input', true],
    ['an AI step', false],
  ] as const) {
    it(`blurs a credential typed by ${name} in every uploaded image and every vision call`, async () => {
      const t = setup([typeStep(actions), submit]);
      const r = await t.runner.run();
      expect(r.detail).toBe('1/1 attempts reproduced');
      expect(t.link.blobs.size).toBeGreaterThan(0);
      for (const [sha, png] of t.link.blobs) expect(spread(png, inner), sha).toBeLessThan(40);
      expect(t.seen.length).toBeGreaterThan(0);
      for (const png of t.seen) expect(spread(png, inner)).toBeLessThan(40);
      // The evidence says so.
      const attempt = (t.link.of('repro.result') as { attempt: { vision_check: { image: { masked: boolean } } } }[])[0]!.attempt;
      expect(attempt.vision_check.image.masked).toBe(true);
    });
  }
});

describe('masked hands', () => {
  it('pass everything else through, and leave hands alone when no credential is masked', async () => {
    const h = new FormDriver();
    expect(maskedHands(h, [{ name: 'demo-user', mask_in_screenshots: false }])).toBe(h);
    const m = maskedHands(h, [{ name: 'demo-user' }]);
    expect(m.viewport).toEqual(h.viewport);
    expect(await m.locate('Sign in')).toEqual(await h.locate('Sign in'));
    await m.close();
    expect(h.closed).toBe(true);
  });

  it('keep a field masked when its screen shows again after another one (a dialog over the form)', async () => {
    const h = new FormDriver();
    const m = maskedHands(h, [{ name: 'demo-user' }]);
    await m.perform(typeStep(true).actions![0]!, [{ name: 'demo-user', value: 's3cret-pass' }]);
    expect(spread(await m.screenshot(), inner)).toBeLessThan(40);
    h.current = solidPng(320, 180, [10, 10, 10]);
    await m.screenshot();
    h.current = TYPED;
    expect(spread(await m.screenshot(), inner)).toBeLessThan(40);
  });
});
