// Records of what the agent did: one input per device action, the act that spans them, what the agent measured and
// reported, and how a replay attempt ended. Class of behaviour: a stream of actions is only usable as evidence when
// nothing is missing from it without saying so, and when no record claims more than was measured.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  Act,
  AttemptEnd,
  checkStreams,
  Gap,
  Input,
  InputReaction,
  Measurement,
  measuredReaction,
  Rejected,
  Report,
  reactionFrom,
  StreamRecord,
  streamProblems,
} from '../src/engine/records.js';
import { newRecordId } from '../src/ids.js';
import { fieldProblems, infraUnknown, known, unknown, unknownProblems } from '../src/model/known.js';

const ok = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success;
const frame = (n: number) => n.toString(16).padStart(64, '0');
const stream = newRecordId('stream');
const actId = newRecordId('act');

/** An input as it is sent: seq n goes from frame n to frame n + 1. */
function input(seq: number, over: Record<string, unknown> = {}) {
  return {
    id: newRecordId('input'),
    stream,
    seq,
    act_id: actId,
    kind: 'press',
    target: { point: { x: 10, y: 20 }, element_id: known('el:1', 0.9, 'assignment'), said: 'the Save button' },
    frames: { before: frame(seq), after: frame(seq + 1) },
    reaction: { first: { type: 'measured', ms: 120 }, settled: { type: 'measured', ms: 400 } },
    cause: { type: 'brain' },
    environment: { viewport: { w: 1280, h: 720 }, app_instance: 'net:http://app.test:3000' },
    acted_at: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}
const rec = (seq: number, over: Record<string, unknown> = {}) => ({ type: 'input', input: input(seq, over) });
const gap = (after_seq: number, s: string = stream) => ({ type: 'gap', gap: { stream: s, after_seq, reason: 'gap_in_stream' } });
const rules = (records: unknown[]) => streamProblems(records.map((r) => StreamRecord.parse(r))).map((p) => p.rule);

describe('a stream with a hole in its sequence, or an input whose before frame is not the previous after frame, is rejected unless a gap record explains it (I5, I6)', () => {
  it('inputs numbered from 0 without a hole, each starting on the frame the last one ended on, are a sound stream', () => {
    expect(rules([rec(0), rec(1), rec(2)])).toEqual([]);
  });

  it('a hole in the sequence is a problem', () => {
    expect(rules([rec(0), rec(2)])).toEqual(['seq_hole']);
    expect(rules([rec(1), rec(2)])).toEqual(['seq_hole']);
  });

  it('a gap record where the hole is explains it', () => {
    expect(rules([rec(0), gap(0), rec(2)])).toEqual([]);
    expect(rules([gap(-1), rec(3), rec(4)])).toEqual([]);
  });

  it('an input whose before frame is not the previous after frame is a problem', () => {
    expect(rules([rec(0), rec(1, { frames: { before: frame(99), after: frame(2) } }), rec(2)])).toEqual(['frame_break']);
  });

  it('a gap record between the two inputs explains the break, and only that one', () => {
    const broken = rec(1, { frames: { before: frame(99), after: frame(2) } });
    expect(rules([rec(0), gap(0), broken, rec(2)])).toEqual([]);
    expect(rules([rec(0), gap(0), broken, rec(2, { frames: { before: frame(77), after: frame(3) } })])).toEqual(['frame_break']);
  });

  it('a gap explains what follows it, not a hole elsewhere', () => {
    expect(rules([rec(0), gap(0), rec(1), rec(3)])).toEqual(['seq_hole']);
    expect(rules([rec(0), rec(1), gap(0), rec(3)])).toEqual(['gap_misplaced', 'seq_hole']);
  });

  it('an input that comes again or out of order is a problem, with or without a gap', () => {
    expect(rules([rec(0), rec(1), rec(1)])).toEqual(['seq_repeat']);
    expect(rules([rec(0), rec(1), gap(1), rec(0)])).toEqual(['seq_repeat']);
  });

  it('streams are checked apart: each has its own sequence and its own frames', () => {
    const other = newRecordId('stream');
    expect(rules([rec(0), rec(0, { stream: other }), rec(1), rec(1, { stream: other })])).toEqual([]);
    expect(rules([rec(0), rec(0, { stream: other }), rec(2), rec(1, { stream: other })])).toEqual(['seq_hole']);
    expect(rules([rec(0), gap(0, other), rec(2)])).toEqual(['gap_misplaced', 'seq_hole']);
  });

  it('a check can go on where the last one stopped', () => {
    const first = checkStreams([rec(0), rec(1)].map((r) => StreamRecord.parse(r)));
    expect(first.problems).toEqual([]);
    expect(first.states).toEqual([
      {
        stream,
        last_seq: 1,
        last_after: frame(2),
        gap: false,
        ended: false,
        open: [
          { seq: 0, act_id: actId },
          { seq: 1, act_id: actId },
        ],
        closed_acts: [],
      },
    ]);
    const batch = (records: unknown[]) =>
      streamProblems(
        records.map((r) => StreamRecord.parse(r)),
        first.states,
      ).map((p) => p.rule);
    expect(batch([rec(2)])).toEqual([]);
    expect(batch([rec(3)])).toEqual(['seq_hole']);
    expect(batch([rec(2, { frames: { before: frame(50), after: frame(3) } })])).toEqual(['frame_break']);
    expect(batch([gap(1), rec(5)])).toEqual([]);
  });

  it('a hole or a break is reported once, and the stream goes on from there', () => {
    expect(rules([rec(0), rec(2), rec(3), rec(4)])).toEqual(['seq_hole']);
    expect(rules([rec(0), rec(1, { frames: { before: frame(99), after: frame(2) } }), rec(2), rec(3)])).toEqual(['frame_break']);
  });

  it('nothing follows the end of an attempt in its stream', () => {
    const end = {
      type: 'attempt_end',
      attempt_end: { attempt_id: 'att_1', plan_id: 'plan_1', stream, steps: [], ended: { type: 'completed' }, measurements: [] },
    };
    expect(rules([rec(0), end])).toEqual([]);
    expect(rules([rec(0), end, rec(1)])).toEqual(['after_end']);
  });

  const act = (first_seq: number, last_seq: number, id: string = actId) => ({
    type: 'act',
    act: { id, stream, first_seq, last_seq, said: { instruction: 'save the form' } },
  });
  const end = {
    type: 'attempt_end',
    attempt_end: { attempt_id: 'att_1', plan_id: 'plan_1', stream, steps: [], ended: { type: 'completed' }, measurements: [] },
  };

  it('an input belongs to the span of its act, and an act closes after its inputs', () => {
    expect(rules([rec(0), rec(1), act(0, 1)])).toEqual([]);
    expect(rules([rec(0), rec(1), act(0, 0)])).toEqual(['outside_act']);
    expect(rules([rec(0), rec(1, { act_id: newRecordId('act') }), act(0, 1)])).toEqual(['outside_act']);
    expect(rules([rec(0), act(0, 0), rec(1)])).toEqual(['outside_act']);
    const second = newRecordId('act');
    expect(rules([rec(0), act(0, 0), rec(1, { act_id: second }), rec(2, { act_id: second }), act(1, 2, second)])).toEqual([]);
  });

  it('the answer is the same wherever the stream is cut into batches', () => {
    const cut = (records: unknown[], at: number) => {
      const parsed = records.map((r) => StreamRecord.parse(r));
      const head = checkStreams(parsed.slice(0, at));
      return [...head.problems, ...streamProblems(parsed.slice(at), head.states)].map((p) => p.rule);
    };
    const streams = [
      [rec(0), rec(1), act(0, 0)],
      [rec(0), act(0, 0), rec(1)],
      [rec(0), gap(0), rec(4), rec(5)],
      [rec(0), rec(1), end, rec(2)],
      [rec(0), rec(2), rec(3, { frames: { before: frame(9), after: frame(4) } })],
    ];
    for (const records of streams)
      for (let at = 0; at <= records.length; at++) expect(cut(records, at), `cut at ${at}`).toEqual(rules(records));
    expect(streams.map(rules)).toEqual([['outside_act'], ['outside_act'], [], ['after_end'], ['seq_hole', 'frame_break']]);
  });

  it('every problem says where it is', () => {
    const [p] = streamProblems([rec(0), rec(2)].map((r) => StreamRecord.parse(r)));
    expect(p).toMatchObject({ stream, seq: 2, rule: 'seq_hole' });
    expect(p?.problem).toMatch(/expected 1/);
  });
});

describe('one device action, one input (I5)', () => {
  it('the kind comes from the closed list of device calls', () => {
    for (const kind of ['press', 'type', 'key', 'scroll', 'hover', 'drag', 'navigate', 'reload', 'wait'])
      expect(ok(Input, input(0, { kind }))).toBe(true);
    for (const kind of ['click', 'other', '', undefined]) expect(ok(Input, input(0, { kind }))).toBe(false);
  });

  it('seq is a whole number from 0', () => {
    for (const seq of [-1, 0.5, '0']) expect(ok(Input, input(0, { seq }))).toBe(false);
  });

  it('an input always carries both frames, a cause, where it ran and when', () => {
    for (const key of ['frames', 'cause', 'environment', 'acted_at', 'reaction', 'act_id', 'stream', 'id', 'target']) {
      const rest: Record<string, unknown> = input(0);
      delete rest[key];
      expect(ok(Input, rest), key).toBe(false);
    }
    expect(ok(Input, input(0, { frames: { before: frame(0) } }))).toBe(false);
    expect(ok(Input, input(0, { environment: { viewport: { w: 1280, h: 720 } } }))).toBe(false);
  });

  it('the element of a target is a Known: copied from an assignment, or said to be unknown, or left out', () => {
    expect(ok(Input, input(0, { target: {} }))).toBe(true);
    expect(ok(Input, input(0, { target: { element_id: unknown('not_read') } }))).toBe(true);
    expect(ok(Input, input(0, { target: { element_id: 'el:1' } }))).toBe(false);
    expect(ok(Input, input(0, { target: { element_id: null } }))).toBe(false);
  });

  it('a value says whether it is masked', () => {
    expect(ok(Input, input(0, { kind: 'type', value: { text: '{{cred:admin}}', masked: true } }))).toBe(true);
    expect(ok(Input, input(0, { kind: 'type', value: { text: 'hello' } }))).toBe(false);
  });

  it('the cause is one of: the brain, a retry of an input, a route edge, a probe, a setup step', () => {
    for (const cause of [
      { type: 'brain' },
      { type: 'retry_of', input: newRecordId('input'), reason: 'not located' },
      { type: 'route', edge: 'e:1' },
      { type: 'probe' },
      { type: 'setup' },
    ])
      expect(ok(Input, input(0, { cause }))).toBe(true);
    for (const cause of [{ type: 'retry_of' }, { type: 'route' }, { type: 'user' }, 'brain'])
      expect(ok(Input, input(0, { cause }))).toBe(false);
  });
});

describe('a reaction time that includes agent work is an upper bound, never a measurement (I7)', () => {
  it('a time without agent work is measured; a time with it is at most', () => {
    expect(reactionFrom({ ms: 120, includes_agent_work: false })).toEqual({ type: 'measured', ms: 120 });
    expect(reactionFrom({ ms: 900, includes_agent_work: true })).toEqual({ type: 'at_most', ms: 900 });
  });

  it('a measured reaction cannot be built from a time that includes agent work', () => {
    expect(measuredReaction({ ms: 120, includes_agent_work: false })).toEqual({ type: 'measured', ms: 120 });
    // @ts-expect-error the type refuses a time that includes agent work
    expect(() => measuredReaction({ ms: 900, includes_agent_work: true })).toThrow(/agent work/);
    const fromOutside: { ms: number; includes_agent_work: boolean } = JSON.parse('{"ms":900,"includes_agent_work":true}');
    expect(reactionFrom(fromOutside).type).toBe('at_most');
  });

  it('a time that does not say whether agent work is in it is at most, and a time that is no time is refused', () => {
    const noFlag: { ms: number; includes_agent_work: boolean } = JSON.parse('{"ms":900}');
    expect(reactionFrom(noFlag)).toEqual({ type: 'at_most', ms: 900 });
    const noFlagFalse: { ms: number; includes_agent_work: false } = JSON.parse('{"ms":900}');
    expect(() => measuredReaction(noFlagFalse)).toThrow(/agent work/);
    expect(() => reactionFrom({ ms: -5, includes_agent_work: true })).toThrow();
    expect(() => reactionFrom({ ms: Number.NaN, includes_agent_work: false })).toThrow();
  });

  it('a reaction is measured, at most, none within a time, or not watched with a reason', () => {
    for (const r of [
      { type: 'measured', ms: 0 },
      { type: 'at_most', ms: 5 },
      { type: 'none_within', ms: 2000 },
      { type: 'not_watched', reason: 'not_watched' },
    ])
      expect(ok(InputReaction, r)).toBe(true);
    for (const r of [
      { type: 'measured' },
      { type: 'measured', ms: -1 },
      { type: 'measured', ms: null },
      { type: 'not_watched' },
      { type: 'not_watched', reason: 'busy' },
      { type: 'unknown' },
      null,
    ])
      expect(ok(InputReaction, r)).toBe(false);
  });

  it('the screen cannot have settled before it first reacted', () => {
    expect(ok(Input, input(0, { reaction: { first: { type: 'measured', ms: 500 }, settled: { type: 'measured', ms: 100 } } }))).toBe(false);
    expect(ok(Input, input(0, { reaction: { first: { type: 'none_within', ms: 2000 }, settled: { type: 'measured', ms: 100 } } }))).toBe(
      false,
    );
    expect(ok(Input, input(0, { reaction: { first: { type: 'at_most', ms: 500 }, settled: { type: 'measured', ms: 100 } } }))).toBe(true);
    expect(
      ok(Input, input(0, { reaction: { first: { type: 'none_within', ms: 2000 }, settled: { type: 'none_within', ms: 2000 } } })),
    ).toBe(true);
  });
});

describe('what the agent says and what it measured', () => {
  const measurement = (answer: unknown) => ({
    id: newRecordId('measurement'),
    instrument: 'vision_question',
    question: 'Is the list empty?',
    frames: [frame(1)],
    answer,
  });

  it('an answer is yes, no or a value, as a Known', () => {
    expect(ok(Measurement, measurement(known('yes', 0.8, 'vision')))).toBe(true);
    expect(ok(Measurement, measurement(known('no', 0.8, 'vision')))).toBe(true);
    expect(ok(Measurement, measurement(known({ value: 3 }, 1, 'pixel_probe')))).toBe(true);
    expect(ok(Measurement, measurement(known({ value: '#ff0000' }, 1, 'pixel_probe')))).toBe(true);
    expect(ok(Measurement, measurement('yes'))).toBe(false);
  });

  it('an unclear vision answer is only expressible as unknown, and a failed call as an infra unknown', () => {
    for (const answer of ['unclear', 'maybe', 'unknown', '', null, { value: '' }])
      expect(ok(Measurement, measurement(known(answer, 0.5, 'vision')))).toBe(false);
    expect(ok(Measurement, measurement(unknown('ambiguous')))).toBe(true);
    expect(ok(Measurement, measurement(infraUnknown({ service: 'vision', kind: 'timeout' })))).toBe(true);
  });

  it('a measurement names at least one frame and its instrument', () => {
    expect(ok(Measurement, { ...measurement(unknown('ambiguous')), frames: [] })).toBe(false);
    expect(ok(Measurement, { ...measurement(unknown('ambiguous')), instrument: 'guess' })).toBe(false);
  });

  it('a report carries what the agent said and what it measured, and no verdict of its own', () => {
    const report = {
      id: newRecordId('report'),
      stream,
      at_input: newRecordId('input'),
      said: { what: 'the list stayed empty', expected: 'the new item' },
      measurements: [measurement(unknown('ambiguous'))],
    };
    expect(ok(Report, report)).toBe(true);
    expect(ok(Report, { ...report, measurements: undefined })).toBe(false);
    expect(Object.keys(Report.shape).sort()).toEqual(['at_input', 'id', 'measurements', 'said', 'stream']);
  });

  it('an act is a span of inputs with the words of the brain, and has no frames or outcome', () => {
    const act = {
      id: actId,
      stream,
      first_seq: 0,
      last_seq: 2,
      said: { instruction: 'save the form', thought: 'the form looks complete' },
    };
    expect(ok(Act, act)).toBe(true);
    expect(ok(Act, { ...act, assignment_id: newRecordId('assignment') })).toBe(true);
    expect(ok(Act, { ...act, first_seq: 3 })).toBe(false);
    expect(Object.keys(Act.shape).sort()).toEqual(['assignment_id', 'first_seq', 'id', 'last_seq', 'said', 'stream']);
  });

  it('a gap says after which input the stream broke and why', () => {
    expect(ok(Gap, { stream, after_seq: 4, reason: 'gap_in_stream', detail: 'the agent restarted' })).toBe(true);
    expect(ok(Gap, { stream, after_seq: 4 })).toBe(false);
    expect(ok(Gap, { stream, after_seq: 4, reason: 'crash' })).toBe(false);
    expect(ok(Gap, { stream, after_seq: -2, reason: 'gap_in_stream' })).toBe(false);
    expect(ok(Gap, { stream, after_seq: 4, reason: 'infra' })).toBe(false);
    expect(ok(Gap, { stream, after_seq: 4, reason: 'infra', infra: { service: 'vision', kind: 'outage' } })).toBe(true);
  });

  it('a record the agent finds invalid is sent as rejected, with the raw record as it was', () => {
    expect(Rejected.parse({ stream, kind: 'input', reason: 'seq is missing', raw: { anything: [1, null] } }).raw).toEqual({
      anything: [1, null],
    });
    expect(ok(Rejected, { stream, kind: 'input', reason: '', raw: {} })).toBe(false);
    expect(ok(Rejected, { stream, kind: 'input', reason: 'seq is missing' })).toBe(false);
  });
});

describe('the end of an attempt carries no outcome', () => {
  const end = (over: Record<string, unknown> = {}) => ({
    attempt_id: newRecordId('attempt'),
    plan_id: 'plan:1',
    stream,
    steps: [
      { step: 0, input_ids: [newRecordId('input')], located: known(true, 0.9, 'locator') },
      { step: 1, input_ids: [], located: unknown('not_read') },
    ],
    ended: { type: 'completed' },
    measurements: [],
    ...over,
  });

  it('it says which inputs each step took, whether its target was located, and how it ended', () => {
    expect(ok(AttemptEnd, end())).toBe(true);
    expect(ok(AttemptEnd, end({ ended: { type: 'stopped_at', step: 1, reason: 'diverged', detail: 'another screen' } }))).toBe(true);
    expect(ok(AttemptEnd, end({ ended: { type: 'stopped_at', step: 1 } }))).toBe(false);
    expect(ok(AttemptEnd, end({ ended: { type: 'reproduced' } }))).toBe(false);
    expect(ok(AttemptEnd, end({ ended: { type: 'stopped_at', step: 7, reason: 'diverged' } }))).toBe(false);
    expect(ok(AttemptEnd, end({ steps: [0, 0].map((step) => ({ step, input_ids: [], located: unknown('not_read') })) }))).toBe(false);
  });

  it('AttemptEnd has no outcome field, and one that is sent anyway is refused', () => {
    expect(Object.keys(AttemptEnd.shape).filter((k) => /outcome|verdict|result|reproduced/.test(k))).toEqual(['outcome']);
    for (const outcome of ['reproduced', 'not_reproduced', null, { type: 'reproduced' }])
      expect(ok(AttemptEnd, end({ outcome }))).toBe(false);
  });

  it('whether a step located its target is a Known, never a bare flag', () => {
    expect(ok(AttemptEnd, end({ steps: [{ step: 0, input_ids: [], located: true }] }))).toBe(false);
    expect(ok(AttemptEnd, end({ steps: [{ step: 0, input_ids: [], located: null }] }))).toBe(false);
  });
});

describe('no record has a nullable field, and an unknown passes through each of them unchanged (I1, I2)', () => {
  const measurement = {
    id: newRecordId('measurement'),
    instrument: 'timing',
    question: 'How long until the first change?',
    frames: [frame(1)],
    answer: known({ value: 120 }, 1, 'timer'),
  };
  const attemptEnd = {
    attempt_id: newRecordId('attempt'),
    plan_id: 'plan:1',
    stream,
    steps: [{ step: 0, input_ids: [], located: known(true, 1, 'locator') }],
    ended: { type: 'completed' },
    measurements: [measurement],
  };
  const report = {
    id: newRecordId('report'),
    stream,
    at_input: newRecordId('input'),
    said: { what: 'w', expected: 'e' },
    measurements: [measurement],
  };

  it.each([
    ['Input', Input, []],
    ['Act', Act, []],
    ['Gap', Gap, []],
    ['Rejected', Rejected, ['raw']],
    ['Measurement', Measurement, []],
    ['Report', Report, []],
    ['AttemptEnd', AttemptEnd, []],
    ['InputReaction', InputReaction, []],
    ['StreamRecord', StreamRecord, ['rejected.raw']],
  ] as const)('%s has no nullable, defaulted or untyped field', (_, schema, opaque) => {
    expect(fieldProblems(schema, { opaque })).toEqual([]);
  });

  it.each([
    ['Input', Input, input(0)],
    ['Measurement', Measurement, measurement],
    ['Report', Report, report],
    ['AttemptEnd', AttemptEnd, attemptEnd],
    ['StreamRecord', StreamRecord, { type: 'input', input: input(0) }],
    ['StreamRecord', StreamRecord, { type: 'attempt_end', attempt_end: attemptEnd }],
  ] as const)('%s hands every unknown through as it is', (_, schema, sample) => {
    expect(unknownProblems(schema, sample)).toEqual([]);
  });
});
