// What the agent says it saw travels as a report on the session's stream (host/suspects.ts): the words it used and
// the answers to its own checks as measurements. The agent decides nothing: a check that was unclear or could not run
// is a measurement with an unknown answer, and the report is sent all the same.
// Each case names the general class of behaviour it covers. The vision caller is scripted; no model is called.
import {
  type ActVerification,
  InfraError,
  type InputId,
  type Measurement,
  newRecordId,
  type Report,
  StreamRecord,
  type SuspectReport,
} from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { type ActRecord, type Shot, StepRecorder } from '../src/host/steps.js';
import { SuspectFlow, SuspectReporter } from '../src/host/suspects.js';
import { imageRefFor } from '../src/image/png.js';
import { type VisionCaller, VisionClient } from '../src/vision/client.js';
import { InfraFailure } from '../src/vision/infra.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

type Reply = { answer: string; explanation: string } | Error;

/** A vision caller that answers from a list, in order; an Error in the list is thrown. */
function scripted(replies: Reply[]): VisionCaller & { calls: number } {
  const v = {
    calls: 0,
    endpoint: { id: null, name: 'test' } as unknown as VisionCaller['endpoint'],
    async call() {
      v.calls++;
      const next = replies.shift() ?? { answer: 'yes', explanation: 'It is shown.' };
      if (next instanceof Error) throw next;
      return { text: JSON.stringify(next), reasoning: null, usage: { input: 800, output: 9 }, ms: 7, model: 'm' };
    },
  };
  return v;
}

const outage = () =>
  new InfraFailure(
    InfraError.parse({
      service: 'vision',
      kind: 'server',
      http_status: 503,
      provider_message: 'the model is loading',
      endpoint: null,
      retry_at: null,
      at: '2026-12-01T10:00:00.000Z',
    }),
  );

const REPORT = {
  title: 'Save shows an error',
  severity: 'S2' as const,
  expected: 'the task is saved',
  actual: 'an error banner is shown after Save',
  steps: 'open the task, press Save',
  symptom_check: 'Is an error banner shown?',
  symptom_kind: 'static' as const,
};

function make(
  replies: Reply[],
  o: {
    input?: boolean;
    credentials?: { name: string; value: string }[];
    /** The last act of the session, given the id of the latest step (the one a report is made at). */
    act?: (latestStepId: string) => ActRecord;
  } = {},
) {
  const ctx = { ...sessionContext(), ...(o.credentials ? { credentials: o.credentials } : {}) };
  const steps = new StepRecorder(ctx);
  const link = new FakeLink();
  const shot: Shot = { png: SCREENS.detail, ref: imageRefFor(SCREENS.detail, { masked: false }) };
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
  if (o.act) steps.recordAct(o.act(stepId));
  const vision = scripted(replies);
  const records: StreamRecord[] = [];
  const stored = new Set<string>();
  const input: InputId | null = o.input === false ? null : newRecordId('input');
  const flow = new SuspectFlow({
    vision,
    cost: { symptom_decision_on_full: true, ask_clipping_contrast: false },
    steps,
    reporter: new SuspectReporter(ctx, link),
    link,
    store: (s) => void stored.add(s.ref.sha256),
    look: async () => {
      throw new Error('a step was already seen');
    },
    screenId: () => 'scr_test0001',
    maskText: (t) => t,
    dedupeHint: async () => null,
    reports: { stream: newRecordId('stream'), lastInputId: () => input, send: (r) => void records.push(StreamRecord.parse(r)) },
  });
  return { flow, vision, records, stored, shot, input, steps, link, stepId };
}

const frameOf = (png: Buffer): Shot => ({ png, ref: imageRefFor(png, { masked: false }) });
const suspectsOf = (link: FakeLink): SuspectReport[] => (link.of('finding.suspect') as { suspect: SuspectReport }[]).map((p) => p.suspect);
const verified = { outcome: 'local', verified: true, method: 'pixel', note: null, retried: false } satisfies ActVerification;

/** An act that ended on the reported screen (SCREENS.detail), from another screen. */
const actOf = (stepId: string, extra: Partial<ActRecord> = {}): ActRecord => ({
  stepId,
  verification: verified,
  targetRect: null,
  before: frameOf(SCREENS.list),
  after: frameOf(SCREENS.detail),
  instruction: 'click Save',
  screenName: 'Detail',
  ...extra,
});

const reportsOf = (rs: StreamRecord[]): Report[] => rs.flatMap((r) => (r.type === 'report' ? [r.report] : []));
const only = (m: Measurement[]): Measurement => {
  expect(m).toHaveLength(1);
  return m[0] as Measurement;
};

describe('a report whose vision check is unclear or failed is still sent, with that measurement unknown', () => {
  it('unclear: the answer is unknown because the reading is ambiguous', async () => {
    const { flow, records, shot, input } = make([{ answer: 'unclear', explanation: 'A banner is partly covered.' }]);
    await flow.report(REPORT);
    const [report] = reportsOf(records);
    expect(report).toMatchObject({ at_input: input, said: { what: REPORT.actual, expected: REPORT.expected } });
    const m = only(report!.measurements);
    expect(m).toMatchObject({ instrument: 'vision_question', question: REPORT.symptom_check, frames: [shot.ref.sha256] });
    expect(m.answer).toMatchObject({ known: false, reason: 'ambiguous' });
  });

  it('the vision service is out: the answer is unknown because of that service, and the report is sent', async () => {
    const { flow, records, shot } = make([outage()]);
    await flow.report(REPORT);
    const m = only(reportsOf(records)[0]!.measurements);
    expect(m).toMatchObject({ instrument: 'vision_question', question: REPORT.symptom_check, frames: [shot.ref.sha256] });
    expect(m.answer).toMatchObject({ known: false, reason: 'infra', infra: { service: 'vision', kind: 'outage' } });
  });

  it('the check failed for another reason (a reply that is no answer): the answer is unknown, not read', async () => {
    const { flow, records } = make([new Error('vision reply was cut off')]);
    await flow.report(REPORT);
    expect(only(reportsOf(records)[0]!.measurements).answer).toMatchObject({ known: false, reason: 'not_read' });
  });
});

describe('the agent decides nothing about its report', () => {
  it('a clear no is a measurement like a yes: the report is sent either way', async () => {
    for (const answer of ['yes', 'no'] as const) {
      const { flow, records } = make([{ answer, explanation: 'Looked at the banner area.' }]);
      await flow.report(REPORT);
      const m = only(reportsOf(records)[0]!.measurements);
      expect(m.answer).toMatchObject({ known: true, value: answer, source: 'vision_question' });
    }
  });

  it('a report is sent at the step it was made whatever the answer: yes, no and unclear all leave one finding.suspect and one report record', async () => {
    for (const answer of ['yes', 'no', 'unclear'] as const) {
      // The last act was made at an earlier step than the one the report is made at.
      const { flow, records, link, stepId, shot } = make([{ answer, explanation: 'Looked at the banner area.' }], {
        act: () => actOf('stp_earlier01'),
      });
      const out = await flow.report(REPORT);
      const suspects = suspectsOf(link);
      expect(suspects).toHaveLength(1);
      expect(suspects[0]).toMatchObject({
        finding_id: out.finding_id,
        step_id: stepId,
        gate: {
          act: { step_id: 'stp_earlier01' },
          symptom: { question: REPORT.symptom_check, answer, image: { sha256: shot.ref.sha256 } },
        },
      });
      // The evidence is the reported step and its screen, never another step.
      expect(suspects[0]!.evidence).toMatchObject([
        { kind: 'screenshot', step_id: stepId, image: { sha256: shot.ref.sha256 } },
        { kind: 'step', step_id: stepId },
      ]);
      expect(suspects[0]!.evidence).toHaveLength(2);
      expect(reportsOf(records)).toHaveLength(1);
      expect(records).toHaveLength(1);
      expect(out.status).toBe(answer === 'yes' ? 'suspect' : 'rejected_at_gate');
    }
  });

  it('a static symptom is asked once, of the screen now: no earlier frame is asked', async () => {
    // The screen before the last act differs from the screen now, and the act needed a second click, so it has a
    // first-try frame. Neither is asked about, whatever the answer.
    for (const answer of ['yes', 'no'] as const) {
      const { flow, vision, records, link, shot, steps, stepId } = make([{ answer, explanation: 'Looked at the banner area.' }], {
        act: (latest) =>
          actOf(latest, {
            firstTry: frameOf(SCREENS.listNoise),
            verification: {
              ...verified,
              response: {
                reaction: 'second_click',
                response_ms: null,
                grace_used: true,
                grace_ms: 500,
                check_ms: 250,
                slow_response_ms: 1000,
              },
            } as ActVerification,
          }),
      });
      await flow.report(REPORT);
      expect(vision.calls).toBe(1);
      expect(steps.pendingCounters).toMatchObject({ check_calls: 1 });
      const m = only(reportsOf(records)[0]!.measurements);
      expect(m).toMatchObject({ question: REPORT.symptom_check, frames: [shot.ref.sha256], answer: { known: true, value: answer } });
      const [suspect] = suspectsOf(link);
      expect(suspect).toMatchObject({ step_id: stepId, gate: { symptom: { answer, image: { sha256: shot.ref.sha256 } } } });
    }
  });

  it('a change symptom is asked once, of the screen before the last act and the screen now', async () => {
    for (const answer of ['yes', 'no'] as const) {
      const before = frameOf(SCREENS.list);
      const { flow, vision, records, link, shot, stored, stepId } = make(
        [{ answer, explanation: 'Image 1 shows 8 tasks, image 2 shows 8.' }],
        {
          act: (latest) => actOf(latest, { before }),
        },
      );
      await flow.report({ ...REPORT, symptom_check: 'Is the task count the same in both images?', symptom_kind: 'change' });
      expect(vision.calls).toBe(1);
      const m = only(reportsOf(records)[0]!.measurements);
      expect(m).toMatchObject({ frames: [before.ref.sha256, shot.ref.sha256], answer: { known: true, value: answer } });
      for (const f of m.frames) expect(stored.has(f)).toBe(true);
      const [suspect] = suspectsOf(link);
      expect(suspect).toMatchObject({
        step_id: stepId,
        symptom_kind: 'change',
        gate: {
          act: { step_id: stepId },
          symptom: { answer, kind: 'change', image: { sha256: shot.ref.sha256 }, before_image: { sha256: before.ref.sha256 } },
        },
      });
      expect(link.blobs.has(before.ref.sha256)).toBe(true);
    }
  });

  it('the report costs the one vision question it cost before: every call is one measurement', async () => {
    const { flow, vision, records, steps } = make([{ answer: 'no', explanation: 'No banner.' }]);
    await flow.report(REPORT);
    expect(vision.calls).toBe(1);
    expect(steps.pendingCounters).toMatchObject({ check_calls: 1 });
    expect(reportsOf(records)[0]!.measurements).toHaveLength(1);
  });

  it('every frame a measurement names is stored', async () => {
    const { flow, records, stored } = make([{ answer: 'yes', explanation: 'A red banner.' }]);
    await flow.report(REPORT);
    for (const m of reportsOf(records)[0]!.measurements) for (const f of m.frames) expect(stored.has(f)).toBe(true);
  });

  it('a secret in the words of the agent or in what the model read never travels', async () => {
    const { flow, records } = make([{ answer: 'unclear', explanation: 'The field shows hunter2-pass twice.' }], {
      credentials: [{ name: 'pw', value: 'hunter2-pass' }],
    });
    await flow.report({ ...REPORT, actual: 'the password hunter2-pass is shown in clear', symptom_check: 'Is hunter2-pass visible?' });
    expect(JSON.stringify(records)).not.toContain('hunter2-pass');
    expect(reportsOf(records)[0]!.said.what).toBe('the password {{cred:pw}} is shown in clear');
  });
});

describe('a report that cannot name its input', () => {
  it('is sent on as it is, rejected with the reason, never dropped', async () => {
    const { flow, records } = make([{ answer: 'yes', explanation: 'A red banner.' }], { input: false });
    await flow.report(REPORT);
    expect(reportsOf(records)).toEqual([]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: 'rejected', rejected: { kind: 'report' } });
  });
});

describe('a slow first reaction the agent measured itself', () => {
  it('is a report with the time as a timing measurement, and no vision question', async () => {
    const { flow, vision, records, shot, input } = make([]);
    const quiet: Shot = { png: SCREENS.list, ref: imageRefFor(SCREENS.list, { masked: false }) };
    flow.raiseSlowResponse({
      stepId: 'stp_test0001',
      verification: { outcome: 'local', verified: true, method: 'pixel', note: null, retried: false },
      instruction: 'click Save',
      screen: { key: 'detail', id: 'scr_test0001', name: 'Detail' },
      response: { reaction: 'within_grace', response_ms: 4200, grace_used: true, grace_ms: 3000, check_ms: 250, slow_response_ms: 1000 },
      before: quiet,
      quiet: null,
      changed: shot,
    });
    expect(vision.calls).toBe(0);
    const [report] = reportsOf(records);
    expect(report!.at_input).toBe(input);
    const m = only(report!.measurements);
    expect(m).toMatchObject({ instrument: 'timing', frames: [quiet.ref.sha256, shot.ref.sha256] });
    expect(m.answer).toMatchObject({ known: true, value: { value: 4200 } });
  });
});

describe('a report of a session', () => {
  it("goes on the session's stream, at the last input the session made", async () => {
    const vision = await new MockVision().start();
    try {
      const link = new FakeLink({
        'screen.identify': memoryMatcher().identify,
        'finding.dedupe_hint': () => ({ possible_duplicate: null }),
      });
      const host = new SessionHost(
        sessionContext({ mode: 'mission', appInstance: 'inst_sample_1' }),
        new FakeHands(SCREENS.list, []),
        new VisionClient(visionEndpoint(vision.url)),
        link,
        async () => {},
      );
      await host.call('look', {});
      await host.call('scroll', { direction: 'down' });
      await host.call('report_suspect', REPORT);
      const rs = (link.of('stream.record') as { record: unknown }[]).map((p) => StreamRecord.parse(p.record));
      const inputs = rs.flatMap((r) => (r.type === 'input' ? [r.input] : []));
      const [report] = reportsOf(rs);
      expect(inputs).toHaveLength(1);
      expect(report).toMatchObject({ stream: inputs[0]!.stream, at_input: inputs[0]!.id, said: { what: REPORT.actual } });
      expect(report!.measurements.length).toBeGreaterThan(0);
    } finally {
      await vision.stop();
    }
  });
});
