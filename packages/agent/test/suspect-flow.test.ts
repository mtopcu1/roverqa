// SuspectFlow at its own seam: a scripted vision caller, a real StepRecorder and a real SuspectReporter on a stream.
// A report's one question is asked, the report goes on the stream masked with the answer as its measurement, and the
// vision calls of the question are counted on the recorder.
import { newRecordId, type StreamRecord } from '@roverqa/shared';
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
    const link = new FakeLink();
    const png = SCREENS.detail;
    const shot: Shot = { png, ref: imageRefFor(png, { masked: false }) };
    steps.saw(shot);
    steps.finish(steps.begin(null), {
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
    const records: StreamRecord[] = [];
    const input = newRecordId('input');
    const flow = new SuspectFlow({
      vision,
      cost: { symptom_decision_on_full: true, ask_clipping_contrast: false },
      steps,
      reporter: new SuspectReporter(ctx, { stream: newRecordId('stream'), lastInputId: () => input, send: (r) => void records.push(r) }),
      link,
      store: () => {},
      look: async () => {
        throw new Error('a step was already seen');
      },
      screenId: () => 'scr_test0001',
      maskText: (t) => t,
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

    expect(records).toHaveLength(1);
    const r = records[0]!;
    if (r.type !== 'report') throw new Error(`a ${r.type} record, not a report`);
    expect(r.report).toMatchObject({
      id: out.report_id,
      at_input: input,
      said: { what: 'the PIN {{cred:pin}} is shown', expected: 'no PIN on screen' },
    });
    expect(r.report.measurements).toHaveLength(1);
    expect(r.report.measurements[0]).toMatchObject({
      instrument: 'vision_question',
      question: 'Is the PIN shown?',
      frames: [shot.ref.sha256],
      answer: { known: true, value: 'yes' },
    });
    expect(flow.titles).toEqual(['PIN {{cred:pin}} shown in clear']);
    expect(steps.pendingCounters).toMatchObject({ check_calls: 1, check_input_tokens: 800 });
    // Nothing else leaves the agent for it.
    expect(link.durable).toEqual([]);
    expect(link.rpcCalls).toEqual([]);
  });
});
