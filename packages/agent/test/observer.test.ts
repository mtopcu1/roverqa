// Observer at its own seam: a scripted vision caller, a fake link and a real StepRecorder. A new screen costs one
// describe call, recorded on the step; the same screen again reuses it and only counts the reuse.
import { describe, expect, it } from 'vitest';
import { Observer } from '../src/host/observer.js';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { imageRefFor } from '../src/image/png.js';
import type { VisionCaller } from '../src/vision/client.js';
import { FakeLink, SCREENS, sessionContext } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION } from './helpers/mock-vision.js';

function describer(): VisionCaller & { calls: number } {
  const v = {
    calls: 0,
    endpoint: { id: null, name: 'test' } as unknown as VisionCaller['endpoint'],
    async call() {
      v.calls++;
      return { text: JSON.stringify(CANNED_DESCRIPTION), reasoning: null, usage: { input: 700, output: 40 }, ms: 12, model: 'm' };
    },
  };
  return v;
}

const shot = (png: Buffer): Shot => ({ png, ref: imageRefFor(png, { masked: false }) });

describe('Observer', () => {
  it('records one describe on the step for a new screen, and only a reuse counter for the same screen again', async () => {
    const ctx = sessionContext();
    const steps = new StepRecorder(ctx);
    const vision = describer();
    const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
    const observer = new Observer({ ctx, vision, link, steps, controlFailed: () => 'offline' });

    const first = steps.begin(null);
    const a = await observer.observe(first, shot(SCREENS.list), 'look', null);
    expect(a.unchanged).toBe(false);
    expect(vision.calls).toBe(1);
    expect(first.usage.map((u) => [u.purpose, u.step_id, u.input_tokens])).toEqual([['describe', first.id, 700]]);
    expect(first.observationIds).toEqual([a.observation.id]);
    expect(steps.pendingCounters).toEqual({ describe_calls: 1 });
    steps.finish(first, {
      tool: 'look',
      instruction: null,
      brainThought: null,
      timings: { actMs: null, screenshotMs: 0, describeMs: a.describeMs, identifyMs: a.identifyMs },
      substeps: [],
      before: null,
      after: a.observation.image,
      atCapture: a.atCapture,
      result: { status: 'ok', summary: null, error: null, verification: null },
    });

    const second = steps.begin(null);
    const b = await observer.observe(second, shot(SCREENS.list), 'look', null);
    expect(b.unchanged).toBe(true);
    expect(vision.calls).toBe(1);
    expect(second.usage).toEqual([]);
    expect(steps.pendingCounters).toEqual({ describe_reused: 1 });
  });
});
