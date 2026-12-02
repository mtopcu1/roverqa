// Generated ids: `<prefix>_<26-char ULID>` (decisions D6, D7), the same in every package.
// Randomness comes from Web Crypto, so this file stays safe for the browser bundle.
import { z } from 'zod';
import { ID_PREFIX, type IdKind, named } from './common.js';
import { ENGINE_ID_PATTERN } from './engine/open.js';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 26-char ULID: 10 chars of millisecond time, then 16 random chars, Crockford base32. Sorts by time. */
export function ulid(nowMs: number = Date.now()): string {
  let t = nowMs;
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  let rand = '';
  for (const b of globalThis.crypto.getRandomValues(new Uint8Array(16))) rand += CROCKFORD[b % 32];
  return time + rand;
}

export function newId(kind: IdKind, nowMs?: number): string {
  return `${ID_PREFIX[kind]}_${ulid(nowMs)}`;
}

// --- Id types of the records that cross a system boundary (docs/reference/engine-contract.md). Each is a string with
// its own type, so an input id can't be handed over where an act id is expected. Whoever owns the thing makes its id;
// everyone else carries it as given and never builds or compares one from parts.

/**
 * Prefixes of the ids an agent or control makes for those records (`<prefix>_<ULID>`, like every id here).
 * A measurement or an attempt can also come from an engine, so their schemas accept any opaque id.
 */
export const RECORD_ID_PREFIX = {
  input: 'inp',
  act: 'act',
  stream: 'stm',
  report: 'rpt',
  assignment: 'asg',
  measurement: 'mes',
  attempt: 'att',
} as const;
export type RecordIdKind = keyof typeof RECORD_ID_PREFIX;

const prefixed = (prefix: string, what: string) =>
  z.string().regex(new RegExp(`^${prefix}_[0-9A-Za-z]{4,40}$`), `expected ${what} id (${prefix}_...)`);
/** An id its owner makes in a format of its own: 1 to 128 characters of letters, digits and `._:-`. Stored as given. */
const opaque = (what: string) => z.string().regex(ENGINE_ID_PATTERN, `expected ${what} id`);

/** One device action. */
export const InputId = named('InputId', prefixed(RECORD_ID_PREFIX.input, 'an input').brand<'InputId'>());
export type InputId = z.infer<typeof InputId>;
/** One span of the brain's work: the inputs it took to carry out one instruction. */
export const ActId = named('ActId', prefixed(RECORD_ID_PREFIX.act, 'an act').brand<'ActId'>());
export type ActId = z.infer<typeof ActId>;
/** One ordered stream of records: what one agent did in one session of one app instance. */
export const StreamId = named('StreamId', prefixed(RECORD_ID_PREFIX.stream, 'a stream').brand<'StreamId'>());
export type StreamId = z.infer<typeof StreamId>;
/** Something an agent reported as looking wrong. */
export const ReportId = named('ReportId', prefixed(RECORD_ID_PREFIX.report, 'a report').brand<'ReportId'>());
export type ReportId = z.infer<typeof ReportId>;
/** One target control assigned to a job. */
export const AssignmentId = named('AssignmentId', prefixed(RECORD_ID_PREFIX.assignment, 'an assignment').brand<'AssignmentId'>());
export type AssignmentId = z.infer<typeof AssignmentId>;
/** A job, as control names it (`job_...`). */
export const JobId = named('JobId', prefixed(ID_PREFIX.job, 'a job').brand<'JobId'>());
export type JobId = z.infer<typeof JobId>;

/** One measurement: a question asked of one or more frames, and its answer. */
export const MeasurementId = named('MeasurementId', opaque('a measurement').brand<'MeasurementId'>());
export type MeasurementId = z.infer<typeof MeasurementId>;
/** One attempt to replay a plan. */
export const AttemptId = named('AttemptId', opaque('an attempt').brand<'AttemptId'>());
export type AttemptId = z.infer<typeof AttemptId>;
/** A plan to verify a lead. */
export const PlanId = named('PlanId', opaque('a plan').brand<'PlanId'>());
export type PlanId = z.infer<typeof PlanId>;
/** A lead: something that may be a defect. */
export const LeadId = named('LeadId', opaque('a lead').brand<'LeadId'>());
export type LeadId = z.infer<typeof LeadId>;
/** An element of the app's interface, as its owner identifies it across frames. */
export const ElementId = named('ElementId', opaque('an element').brand<'ElementId'>());
export type ElementId = z.infer<typeof ElementId>;
/** A screen of the app. */
export const ScreenId = named('ScreenId', opaque('a screen').brand<'ScreenId'>());
export type ScreenId = z.infer<typeof ScreenId>;
/** One state a screen can be in. Never part of what identifies a defect. */
export const StateId = named('StateId', opaque('a state').brand<'StateId'>());
export type StateId = z.infer<typeof StateId>;

/** Longest app instance id. */
export const APP_INSTANCE_ID_MAX = 300;
/** One running instance of the app under test, as control names it. */
export const AppInstanceId = named('AppInstanceId', z.string().min(1).max(APP_INSTANCE_ID_MAX).brand<'AppInstanceId'>());
export type AppInstanceId = z.infer<typeof AppInstanceId>;

/** A frame, named by the lowercase hex SHA-256 of its image bytes. */
export const FrameHash = named(
  'FrameHash',
  z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'expected a frame hash (lowercase hex sha-256)')
    .brand<'FrameHash'>(),
);
export type FrameHash = z.infer<typeof FrameHash>;

interface RecordIds {
  input: InputId;
  act: ActId;
  stream: StreamId;
  report: ReportId;
  assignment: AssignmentId;
  measurement: MeasurementId;
  attempt: AttemptId;
}
const make = (kind: RecordIdKind, nowMs?: number) => `${RECORD_ID_PREFIX[kind]}_${ulid(nowMs)}`;
const MAKERS: { [K in RecordIdKind]: (nowMs?: number) => RecordIds[K] } = {
  input: (nowMs) => InputId.parse(make('input', nowMs)),
  act: (nowMs) => ActId.parse(make('act', nowMs)),
  stream: (nowMs) => StreamId.parse(make('stream', nowMs)),
  report: (nowMs) => ReportId.parse(make('report', nowMs)),
  assignment: (nowMs) => AssignmentId.parse(make('assignment', nowMs)),
  measurement: (nowMs) => MeasurementId.parse(make('measurement', nowMs)),
  attempt: (nowMs) => AttemptId.parse(make('attempt', nowMs)),
};

/** A new id for a record its maker owns, e.g. `newRecordId('input')` gives `inp_01JD...`. */
export function newRecordId<K extends RecordIdKind>(kind: K, nowMs?: number): RecordIds[K] {
  return MAKERS[kind](nowMs);
}
