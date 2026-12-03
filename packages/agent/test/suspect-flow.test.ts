// SuspectFlow at its own seam: a scripted vision caller, a real StepRecorder and a real SuspectReporter on a fake
// link. A report's one question is asked, the report is sent masked with the answer, and the vision calls of the
// question are counted on the recorder.
import type { SuspectReport } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { SuspectFlow, SuspectReporter } from '../src/host/suspects.js';
import { imageRefFor } from '../src/image/png.js';
import type { VisionCaller } from '../src/vision/client.js';
import { FakeLink, SCREENS, sessionContext } from './helpers/fixtures.js';

const vision: VisionCaller = {
  endpoint: { id: null, name: 'test' } as unknown as VisionCaller['endpoint'],
  async call() {
    return {
      text: JSON.stringify({ answer: 'yes', explanation: 'The error banner is shown.' }),
      reasoning: null,
      usage: { input: 800, output: 9 },
      ms: 7,
      model: 'm',
    };
  },
};

describe('SuspectFlow', () => {
  it('asks the one question of a report, sends it masked with the answer, and counts the check on the next step', async () => {
    const ctx = { ...sessionContext(), credentials: [{ name: 'pin', value: '42' }] };
    const steps = new StepRecorder(ctx);
    const link = new FakeLink({ 'finding.dedupe_hint': () => ({ possible_duplicate: null }) });
    const png = SCREENS.detail;
    const shot: Shot = { png, ref: imageRefFor(png, { masked: false }) };
    steps.saw(shot);
    const { id: stepId } = steps.finish(steps.begin(null), {
      tool: 'look',
      instruction: null,
      brainThought: null,
      timings: { actMs: null, screenshotMs: 0, describeMs: null, identifyMs: null },
      substeps: [],
      before: null,
      after: shot.ref,
      atCapture: { screen_id: 'scr_test0001', name: 'Detail', is_new: false, method: 'exact_key', similarity: null },
      result: { status: 'ok', summary: null, error: null, verification: null },
    });
    const flow = new SuspectFlow({
      vision,
      cost: { symptom_decision_on_full: true, ask_clipping_contrast: false },
      steps,
      reporter: new SuspectReporter(ctx, link),
      link,
      store: () => {},
      look: async () => {
        throw new Error('a step was already seen');
      },
      screenId: () => 'scr_test0001',
      maskText: (t) => t,
      dedupeHint: async () => null,
    });

    const out = await flow.report({
      title: 'PIN 42 shown in clear',
      severity: 'S2',
      expected: 'no PIN on screen',
      actual: 'the PIN 42 is shown',
      steps: 'open the detail',
      symptom_check: 'Is the PIN shown?',
      symptom_kind: 'static',
    });

    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    expect(suspect).toMatchObject({ finding_id: out.finding_id, step_id: stepId, title: 'PIN {{cred:pin}} shown in clear' });
    expect(suspect.gate?.symptom?.answer).toBe('yes');
    expect(flow.titles).toEqual(['PIN {{cred:pin}} shown in clear']);
    expect(steps.pendingCounters).toMatchObject({ check_calls: 1, check_input_tokens: 800 });
  });
});
