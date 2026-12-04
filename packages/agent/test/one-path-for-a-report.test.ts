// A report has one path (W02): what the agent says it saw leaves the agent as one `report` record on the session's
// stream, and as nothing else. No suspect frame beside it, no call to control for a duplicate hint: control makes the
// lead from the record, and the checker decides what it is.
import { newRecordId, type StreamRecord } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { type Shot, StepRecorder } from '../src/host/steps.js';
import { type ReportStream, SuspectFlow, SuspectReporter } from '../src/host/suspects.js';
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

/** A stream that keeps what is sent on it. */
function stream(): ReportStream & { sent: StreamRecord[] } {
  const sent: StreamRecord[] = [];
  const input = newRecordId('input');
  return { stream: newRecordId('stream'), lastInputId: () => input, send: (r) => void sent.push(r), sent };
}

describe('a report has one path', () => {
  it('leaves the agent as one report record on the stream, and as nothing else', async () => {
    const ctx = sessionContext();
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
    const reports = stream();
    const flow = new SuspectFlow({
      vision,
      cost: { symptom_decision_on_full: true, ask_clipping_contrast: false },
      steps,
      reporter: new SuspectReporter(ctx, reports),
      link,
      store: () => {},
      look: async () => {
        throw new Error('a step was already seen');
      },
      screenId: () => 'scr_test0001',
      maskText: (t) => t,
    });

    const out = await flow.report({
      title: 'Save shows an error',
      severity: 'S2',
      expected: 'the task is saved',
      actual: 'an error banner is shown after Save',
      steps: 'open a task, press Save',
      symptom_check: 'Is an error banner shown?',
      symptom_kind: 'static',
    });

    expect(reports.sent.map((r) => r.type)).toEqual(['report']);
    expect(reports.sent[0]).toMatchObject({
      report: { id: out.report_id, said: { what: 'an error banner is shown after Save', expected: 'the task is saved' } },
    });
    // Nothing else leaves the agent for it: no frame of its own, no call to control.
    expect(link.durable).toEqual([]);
    expect(link.rpcCalls).toEqual([]);
  });
});
