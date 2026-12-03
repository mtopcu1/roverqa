// Small hand-made records for tests of what control does with them: it stores, orders and forwards them, and reads
// nothing into them. Every builder parses its result with the shared schema, so a test never runs on a record the
// contract would refuse.
import {
  AppHealth,
  Assignment,
  type FrameHash,
  LeadV2,
  newRecordId,
  type StreamId,
  StreamRecord,
  Target,
  Verdict,
  VerifyPlanV2,
} from '@roverqa/shared';

export const frame = (n: number): FrameHash => n.toString(16).padStart(64, '0') as FrameHash;
export const APP = 'net:http://app.test:3000';

/** Builds the records of one stream. Input n goes from frame n to frame n + 1 unless told otherwise. */
export function streamOf(stream: StreamId = newRecordId('stream'), actedAt = '2026-12-01T10:00:00.000Z') {
  const actId = newRecordId('act');
  return {
    stream,
    actId,
    input: (seq: number, over: Record<string, unknown> = {}) =>
      StreamRecord.parse({
        type: 'input',
        input: {
          id: newRecordId('input'),
          stream,
          seq,
          act_id: actId,
          kind: 'press',
          target: { point: { x: 10, y: 20 }, said: 'the Save button' },
          frames: { before: frame(seq), after: frame(seq + 1) },
          reaction: { first: { type: 'at_most', ms: 120 }, settled: { type: 'at_most', ms: 400 } },
          cause: { type: 'brain' },
          environment: { viewport: { w: 1280, h: 720 }, app_instance: APP },
          acted_at: actedAt,
          ...over,
        },
      }),
    act: (first: number, last: number) =>
      StreamRecord.parse({
        type: 'act',
        act: { id: actId, stream, first_seq: first, last_seq: last, said: { instruction: 'save the form' } },
      }),
    gap: (afterSeq: number) => StreamRecord.parse({ type: 'gap', gap: { stream, after_seq: afterSeq, reason: 'gap_in_stream' } }),
    rejected: (raw: unknown = { kind: 'press' }) =>
      StreamRecord.parse({ type: 'rejected', rejected: { stream, kind: 'input', reason: 'no frames', raw } }),
    report: (atInput: string) =>
      StreamRecord.parse({
        type: 'report',
        report: {
          id: newRecordId('report'),
          stream,
          at_input: atInput,
          said: { what: 'the label is cut off', expected: 'the label fits' },
          measurements: [],
        },
      }),
    attemptEnd: (planId = 'plan:1', attemptId = 'att:1') =>
      StreamRecord.parse({
        type: 'attempt_end',
        attempt_end: { attempt_id: attemptId, plan_id: planId, stream, steps: [], ended: { type: 'completed' }, measurements: [] },
      }),
  };
}

/** The id of a record made by `streamOf(...).input`. */
export const inputId = (record: StreamRecord): string => {
  if (record.type !== 'input') throw new Error('not an input');
  return record.input.id;
};

export function lead(over: Record<string, unknown> = {}): LeadV2 {
  const input = newRecordId('input');
  return LeadV2.parse({
    id: 'lead:1',
    oracle: 'rule',
    defect_key: { class: 'text_overflow', anchor: { type: 'element', value: 'el:save' }, screen_id: 'scr:settings' },
    key: 'k:9f2c',
    expectation: { id: 'exp:fits', text: 'a label fits its control' },
    observed: { text: 'the label is cut off' },
    trigger: { input_id: input, seen_at_input_id: input, setup: [] },
    screen_id: 'scr:settings',
    state_id: 'st:settings:dialog-open',
    confidence: 0.8,
    reason_code: 'label_cut',
    gate: { type: 'passed' },
    sightings: [],
    ...over,
  });
}

const VIOLATED = {
  result: 'violated',
  measurement: { type: 'measurement', measurement_id: 'mes:1' },
  confidence: 0.9,
  reason_code: 'label_cut',
};
const CLEAR = { result: 'clear', confidence: 0.9 };
export const UNKNOWN_DIVERGED = { result: 'unknown', known: false, reason: 'diverged' };
const JUDGEMENTS = { violated: VIOLATED, clear: CLEAR, unknown: UNKNOWN_DIVERGED };

/** A verdict for a lead from the results of its attempts, e.g. `verdict('reproduced', ['violated', 'violated'])`. */
export function verdict(
  type: Verdict['verdict']['type'],
  attempts: readonly (keyof typeof JUDGEMENTS)[],
  over: Record<string, unknown> = {},
): Verdict {
  return Verdict.parse({
    lead_id: 'lead:1',
    verdict: type === 'could_not_check' ? { type, reason: { known: false, reason: 'diverged' } } : { type },
    attempts: attempts.map((a, i) => ({ attempt_id: `att:${i}`, strategy: 'full_path', judgement: JUDGEMENTS[a] })),
    ...over,
  });
}

export function plan(over: Record<string, unknown> = {}): VerifyPlanV2 {
  return VerifyPlanV2.parse({
    plan_id: 'plan:1',
    lead_id: 'lead:1',
    strategy: 'full_path',
    steps: [{ kind: 'press', target: { said: 'the Save button' } }],
    measurements_wanted: [{ instrument: 'vision_question', question: 'is the label cut off?', at_step: 0 }],
    ...over,
  });
}

export function target(over: Record<string, unknown> = {}): Target {
  return Target.parse({
    id: 'tgt:1',
    screen_id: 'scr:settings',
    state_id: 'st:settings',
    element: { element_id: { known: true, value: 'el:save', confidence: 0.9, source: 'map' } },
    label: 'Save',
    why: { type: 'untried' },
    ...over,
  });
}

export function assignment(jobId: string, over: Record<string, unknown> = {}): Assignment {
  return Assignment.parse({ id: newRecordId('assignment'), job_id: jobId, target: target(), ...over });
}

export function health(result: 'healthy' | 'unhealthy' | 'unknown', over: Record<string, unknown> = {}): AppHealth {
  return AppHealth.parse({
    app_instance: APP,
    check: 'reachable',
    result: result === 'unknown' ? { known: false, reason: 'not_watched' } : { known: true, value: result, confidence: 1, source: 'probe' },
    at: '2026-12-01T10:00:00.000Z',
    reporter: 'host',
    ...over,
  });
}
