// ActPipeline at its own seam: fake hands, a fake clock and a real StepRecorder. What an act that changed nothing
// records (the plan usage of both tries, the grace counter) lands on the step through the recorder.
import { describe, expect, it } from 'vitest';
import { ActPipeline, type CapturedShot } from '../src/host/act.js';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { imageRefFor } from '../src/image/png.js';
import { credentialHands } from '../src/masking/index.js';
import type { VisionCaller } from '../src/vision/client.js';
import { FakeHands, SCREENS, sessionContext } from './helpers/fixtures.js';

const noVision: VisionCaller = {
  endpoint: { id: null, name: 'unused' } as unknown as VisionCaller['endpoint'],
  call: async () => {
    throw new Error('no vision call expected');
  },
};

function pipeline(hands: FakeHands, steps: StepRecorder) {
  const clock = { t: 0 };
  const shot = async (): Promise<Shot> => {
    const png = await hands.screenshot();
    return { png, ref: imageRefFor(png, { masked: false }) };
  };
  const capture = async (): Promise<CapturedShot> => ({ ...(await shot()), ms: 1 });
  const p = new ActPipeline({
    hands: credentialHands(hands, []),
    vision: noVision,
    timeouts: { act_ms: 1_000, settle_ms: 0, grace_ms: 1_000 },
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
  return { p, capture };
}

describe('ActPipeline', () => {
  it('records the plan usage of both tries and the grace counter when an act changed nothing', async () => {
    const tokens = { input: 900, output: 10, calls: 2 };
    const hands = new FakeHands(SCREENS.list, [
      { after: SCREENS.list, mapped: { substeps: [], planShots: new Map(), tokens } },
      { after: SCREENS.list, mapped: { substeps: [], planShots: new Map(), tokens: { ...tokens, calls: 1 } } },
    ]);
    const steps = new StepRecorder(sessionContext());
    const { p, capture } = pipeline(hands, steps);
    const draft = steps.begin(null);

    const r = await p.run(draft, { instruction: 'click Save', browser: null, replay: null }, await capture());

    expect(r.change).toBe('none');
    expect(r.retried).toBe(true);
    expect(hands.actOpts.map((o) => o.deepLocate ?? false)).toEqual([false, true]);
    expect(draft.usage.map((u) => [u.purpose, u.image_count, u.step_id])).toEqual([
      ['plan', 2, draft.id],
      ['plan', 1, draft.id],
    ]);
    expect(draft.visionTokens).toEqual({ input: 1_800, output: 20, calls: 3 });
    expect(steps.pendingCounters).toEqual({ grace_used: 1 });
  });
});
