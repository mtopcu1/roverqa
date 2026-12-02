// Unknown is a value: a field that may be missing is a Known<T>, which is either a value with a confidence and a
// source, or an unknown with a reason from one closed list. Class of behaviour: a reading that did not happen must
// stay visibly "not known" from the reader to the last consumer, and never look like a real value on the way.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ActId,
  AppInstanceId,
  AssignmentId,
  AttemptId,
  ElementId,
  FrameHash,
  InputId,
  JobId,
  LeadId,
  MeasurementId,
  newRecordId,
  PlanId,
  RECORD_ID_PREFIX,
  ReportId,
  ScreenId,
  StateId,
  StreamId,
} from '../src/ids.js';
import {
  firstCause,
  hasValue,
  INPUT_KINDS,
  InputKind,
  infraUnknown,
  isUnknown,
  Known,
  known,
  MAX_CAUSE_DEPTH,
  mapKnown,
  passOn,
  UNKNOWN_REASONS,
  Unknown,
  UnknownReason,
  unknown,
} from '../src/model/known.js';

const KnownFlag = Known(z.boolean());
const ok = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success;

describe('an unknown never parses as a known value, and a known never lacks a confidence', () => {
  it('a known value needs its value, a confidence from 0 to 1 and a source', () => {
    expect(ok(KnownFlag, { known: true, value: false, confidence: 0.9, source: 'frame_reader' })).toBe(true);
    expect(ok(KnownFlag, { known: true, value: false, source: 'frame_reader' })).toBe(false);
    expect(ok(KnownFlag, { known: true, value: false, confidence: 0.9 })).toBe(false);
    expect(ok(KnownFlag, { known: true, value: false, confidence: 0.9, source: '' })).toBe(false);
    expect(ok(KnownFlag, { known: true, confidence: 0.9, source: 'frame_reader' })).toBe(false);
    for (const confidence of [-0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY, '0.9', null])
      expect(ok(KnownFlag, { known: true, value: true, confidence, source: 'frame_reader' })).toBe(false);
    for (const confidence of [0, 1]) expect(ok(KnownFlag, { known: true, value: true, confidence, source: 'frame_reader' })).toBe(true);
  });

  it('an unknown that also carries a value, a confidence or a source is rejected, not read as either side', () => {
    expect(ok(KnownFlag, { known: false, reason: 'not_read' })).toBe(true);
    expect(ok(KnownFlag, { known: false, reason: 'not_read', value: false })).toBe(false);
    expect(ok(KnownFlag, { known: false, reason: 'not_read', confidence: 0 })).toBe(false);
    expect(ok(KnownFlag, { known: false, reason: 'not_read', source: 'frame_reader' })).toBe(false);
    expect(ok(Unknown, { known: false, reason: 'not_read', value: false })).toBe(false);
  });

  it('a known value that also carries a reason, a cause or infra details is rejected', () => {
    const base = { known: true, value: true, confidence: 1, source: 'frame_reader' };
    expect(ok(KnownFlag, { ...base, reason: 'not_read' })).toBe(false);
    expect(ok(KnownFlag, { ...base, cause: { known: false, reason: 'not_read' } })).toBe(false);
    expect(ok(KnownFlag, { ...base, infra: { service: 'vision', kind: 'outage' } })).toBe(false);
    expect(ok(KnownFlag, { ...base, detail: 'for people' })).toBe(false);
  });

  it('nothing that stands for "missing" parses as a Known: no null, no bare value, no absent flag', () => {
    for (const v of [null, undefined, false, true, 0, '', [], {}, { value: true, confidence: 1, source: 's' }, { reason: 'not_read' }])
      expect(ok(KnownFlag, v)).toBe(false);
    for (const flag of ['true', 'false', 1, 0, null]) {
      expect(ok(KnownFlag, { known: flag, value: true, confidence: 1, source: 's' })).toBe(false);
      expect(ok(KnownFlag, { known: flag, reason: 'not_read' })).toBe(false);
    }
  });

  it('parsing changes neither side: an unknown comes out as the same unknown, a known as the same known', () => {
    const u = { known: false, reason: 'ambiguous', detail: 'two readings fit' };
    const k = { known: true, value: true, confidence: 0.4, source: 'frame_reader' };
    expect(KnownFlag.parse(u)).toEqual(u);
    expect(KnownFlag.parse(k)).toEqual(k);
  });

  it('the value schema still applies to a known value', () => {
    expect(ok(KnownFlag, { known: true, value: 'yes', confidence: 1, source: 's' })).toBe(false);
    const KnownList = Known(z.array(z.string()));
    expect(KnownList.parse({ known: true, value: [], confidence: 1, source: 's' })).toEqual({
      known: true,
      value: [],
      confidence: 1,
      source: 's',
    });
    expect(KnownList.parse(unknown('not_read'))).toEqual({ known: false, reason: 'not_read' });
  });
});

describe('the reason of an unknown comes from one closed list', () => {
  it('holds exactly the twelve shared reasons', () => {
    expect([...UNKNOWN_REASONS].sort()).toEqual(
      [
        'ambiguous',
        'app_unhealthy',
        'diverged',
        'evidence_missing',
        'expectation_unknown',
        'gap_in_stream',
        'infra',
        'no_prior',
        'not_applicable',
        'not_read',
        'not_tracked',
        'not_watched',
      ].sort(),
    );
    expect(UnknownReason.options).toEqual([...UNKNOWN_REASONS]);
  });

  it('a reason outside the list, or none, is rejected', () => {
    expect(ok(Unknown, { known: false, reason: 'other' })).toBe(false);
    expect(ok(Unknown, { known: false, reason: '' })).toBe(false);
    expect(ok(Unknown, { known: false })).toBe(false);
  });

  it('infra details are required exactly when the reason is infra', () => {
    const infra = { service: 'vision', kind: 'timeout' };
    expect(ok(Unknown, { known: false, reason: 'infra', infra })).toBe(true);
    expect(ok(Unknown, { known: false, reason: 'infra' })).toBe(false);
    for (const reason of UNKNOWN_REASONS.filter((r) => r !== 'infra')) {
      expect(ok(Unknown, { known: false, reason })).toBe(true);
      expect(ok(Unknown, { known: false, reason, infra })).toBe(false);
    }
    for (const kind of ['outage', 'budget', 'auth', 'timeout'])
      expect(ok(Unknown, { known: false, reason: 'infra', infra: { service: 'vision', kind } })).toBe(true);
    expect(ok(Unknown, { known: false, reason: 'infra', infra: { service: 'vision', kind: 'slow' } })).toBe(false);
    expect(ok(Unknown, { known: false, reason: 'infra', infra: { service: '', kind: 'outage' } })).toBe(false);
    expect(ok(Unknown, { known: false, reason: 'infra', infra: { kind: 'outage' } })).toBe(false);
  });

  it('the same rule holds for every unknown in the chain of causes', () => {
    const good = {
      known: false,
      reason: 'evidence_missing',
      cause: { known: false, reason: 'infra', infra: { service: 'vision', kind: 'budget' } },
    };
    expect(Unknown.parse(good)).toEqual(good);
    expect(ok(Unknown, { known: false, reason: 'evidence_missing', cause: { known: false, reason: 'infra' } })).toBe(false);
    expect(
      ok(Unknown, {
        known: false,
        reason: 'evidence_missing',
        cause: { known: false, reason: 'not_read', infra: { service: 'vision', kind: 'budget' } },
      }),
    ).toBe(false);
    expect(ok(Unknown, { known: false, reason: 'evidence_missing', cause: { known: true, value: 1, confidence: 1, source: 's' } })).toBe(
      false,
    );
    expect(ok(Unknown, { known: false, reason: 'evidence_missing', cause: { known: false, reason: 'not_read', value: 1 } })).toBe(false);
  });

  it('a chain of causes has an end', () => {
    const chain = (n: number): Unknown =>
      n === 0 ? unknown('not_read') : { known: false, reason: 'evidence_missing', cause: chain(n - 1) };
    expect(ok(Unknown, chain(MAX_CAUSE_DEPTH))).toBe(true);
    expect(ok(Unknown, chain(MAX_CAUSE_DEPTH + 1))).toBe(false);
    expect(ok(KnownFlag, chain(MAX_CAUSE_DEPTH + 1))).toBe(false);
  });

  it('a very long chain is refused at once, without reading all of it', () => {
    let deep: Unknown = unknown('not_read');
    for (let i = 0; i < 5_000; i++) deep = { known: false, reason: 'evidence_missing', cause: deep };
    const started = performance.now();
    const result = Unknown.safeParse(deep);
    expect(result.success).toBe(false);
    expect(result.error?.issues.length).toBe(1);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('building and passing on', () => {
  it('known() and unknown() build values their schema accepts', () => {
    expect(KnownFlag.parse(known(true, 0.7, 'frame_reader'))).toEqual({
      known: true,
      value: true,
      confidence: 0.7,
      source: 'frame_reader',
    });
    expect(unknown('not_watched')).toEqual({ known: false, reason: 'not_watched' });
    expect(unknown('ambiguous', 'two readings fit')).toEqual({ known: false, reason: 'ambiguous', detail: 'two readings fit' });
    expect(Unknown.parse(infraUnknown({ service: 'vision', kind: 'auth' }, 'key refused'))).toEqual({
      known: false,
      reason: 'infra',
      detail: 'key refused',
      infra: { service: 'vision', kind: 'auth' },
    });
    // @ts-expect-error an infra unknown is built with infraUnknown, which takes the service and kind
    unknown('infra');
  });

  it('a builder never makes an unknown its schema refuses: a long detail is cut, a wrong service throws', () => {
    const long = 'x'.repeat(5_000);
    expect(ok(Unknown, unknown('not_read', long))).toBe(true);
    expect(ok(Unknown, infraUnknown({ service: 'vision', kind: 'outage' }, long))).toBe(true);
    expect(ok(Unknown, passOn(unknown('not_read'), 'evidence_missing', long))).toBe(true);
    expect(unknown('not_read', '\u{1F9EA}'.repeat(400)).detail).toMatch(/^(\u{1F9EA})+\.\.\.$/u);
    expect(() => infraUnknown({ service: '', kind: 'outage' })).toThrow();
  });

  it('a known value cannot be built with a confidence outside 0 to 1', () => {
    expect(() => known(true, 1.2, 'frame_reader')).toThrow(/confidence/);
    expect(() => known(true, Number.NaN, 'frame_reader')).toThrow(/confidence/);
    expect(() => known(true, 1, '')).toThrow(/source/);
  });

  it('hasValue and isUnknown tell the two sides apart', () => {
    const k: Known<boolean> = known(false, 1, 's');
    const u: Known<boolean> = unknown('not_read');
    expect([hasValue(k), isUnknown(k)]).toEqual([true, false]);
    expect([hasValue(u), isUnknown(u)]).toEqual([false, true]);
  });

  it('passing an unknown on under a new reason keeps the first reason as the cause (I3)', () => {
    const first = infraUnknown({ service: 'vision', kind: 'outage' });
    const second = passOn(first, 'evidence_missing', 'the answer never arrived');
    const third = passOn(second, 'not_applicable');
    expect(second).toEqual({ known: false, reason: 'evidence_missing', detail: 'the answer never arrived', cause: first });
    expect(firstCause(third)).toEqual(first);
    expect(firstCause(first)).toBe(first);
    expect(Unknown.parse(third)).toEqual(third);
  });

  it('a chain that is already as long as allowed keeps its first cause when passed on again', () => {
    let u: Unknown = unknown('not_read', 'the first');
    for (let i = 0; i < MAX_CAUSE_DEPTH + 5; i++) u = passOn(u, 'evidence_missing');
    expect(ok(Unknown, u)).toBe(true);
    expect(firstCause(u)).toEqual(unknown('not_read', 'the first'));
  });

  it('mapping a Known changes a known value and hands an unknown on untouched (I2, I3)', () => {
    const u = unknown('not_tracked');
    expect(mapKnown(known(2, 0.5, 's'), (n) => n * 2)).toEqual(known(4, 0.5, 's'));
    expect(mapKnown(u as Known<number>, (n) => n * 2)).toBe(u);
  });
});

describe('the input kind list', () => {
  it('holds the nine kinds a device call can be', () => {
    expect([...INPUT_KINDS]).toEqual(['press', 'type', 'key', 'scroll', 'hover', 'drag', 'navigate', 'reload', 'wait']);
    expect(ok(InputKind, 'press')).toBe(true);
    expect(ok(InputKind, 'click')).toBe(false);
    expect(ok(InputKind, 'other')).toBe(false);
  });
});

describe('id types', () => {
  it('ids the agent or control makes carry their prefix', () => {
    for (const [kind, schema] of [
      ['input', InputId],
      ['act', ActId],
      ['stream', StreamId],
      ['assignment', AssignmentId],
    ] as const) {
      const made = newRecordId(kind, 5_000);
      expect(made.startsWith(`${RECORD_ID_PREFIX[kind]}_`)).toBe(true);
      expect(schema.parse(made)).toBe(made);
    }
    expect(ReportId.parse(newRecordId('report'))).toMatch(/^rpt_/);
    expect(MeasurementId.parse(newRecordId('measurement'))).toMatch(/^mes_/);
    expect(AttemptId.parse(newRecordId('attempt'))).toMatch(/^att_/);
    expect(ok(ReportId, newRecordId('input'))).toBe(false);
    expect(ok(InputId, newRecordId('act'))).toBe(false);
    expect(ok(ActId, newRecordId('input'))).toBe(false);
    expect(ok(StreamId, 'stream-1')).toBe(false);
    expect(ok(JobId, 'job_01JD0000000000000000000000')).toBe(true);
    expect(ok(JobId, 'run_01JD0000000000000000000000')).toBe(false);
  });

  it('ids the engine owns are opaque: any id-shaped string, never empty', () => {
    for (const schema of [ElementId, ScreenId, StateId, LeadId, PlanId, MeasurementId, AttemptId]) {
      expect(ok(schema, 'e:12.a-b_c')).toBe(true);
      expect(ok(schema, 'led_01JD0000000000000000000000')).toBe(true);
      expect(ok(schema, '')).toBe(false);
      expect(ok(schema, 'has space')).toBe(false);
      expect(ok(schema, null)).toBe(false);
    }
  });

  it('a frame hash is a lowercase hex sha-256, and an app instance id is a non-empty string', () => {
    expect(ok(FrameHash, 'a'.repeat(64))).toBe(true);
    expect(ok(FrameHash, 'A'.repeat(64))).toBe(false);
    expect(ok(FrameHash, 'a'.repeat(63))).toBe(false);
    expect(ok(AppInstanceId, 'net:http://app.test:3000')).toBe(true);
    expect(ok(AppInstanceId, '')).toBe(false);
  });

  it('two id types do not mix at compile time', () => {
    const input = InputId.parse(newRecordId('input'));
    const takesAct = (_: ActId) => true;
    // @ts-expect-error an input id is not an act id
    takesAct(input);
    expect(takesAct(ActId.parse(newRecordId('act')))).toBe(true);
  });
});
