// Unknown is a value (docs/reference/engine-contract.md). A field that may be missing is a `Known<T>`: either a value
// with a confidence and the source that measured it, or an unknown with a reason from one closed list. The same shape
// in the agent, control and an engine, so "nobody measured this" is never written as null, false, zero or an empty list.
//
// The rules every record follows, with a test kit at the end of this file to prove them on a package's own records:
// - I1: no contract field is nullable. A value that may be missing is a `Known<T>`.
// - I2: an unknown never turns into a known on the way: no default, no false, no empty list, no zero.
// - I3: a consumer that cannot use an unknown passes it on or answers unknown itself, the first reason kept as cause.
// - I4: `detail` is for people. No code branches on it.
import { z } from 'zod';
import { named } from '../common.js';

/**
 * Why a value is not known.
 * - `not_read`: a reader did not run, or failed, on this frame.
 * - `not_watched`: the agent was not measuring at that moment.
 * - `not_tracked`: this dimension of the screen state is not followed.
 * - `no_prior`: the first frame of a stream: nothing to compare with.
 * - `gap_in_stream`: an input or a frame is missing between two records.
 * - `ambiguous`: two readings fit and the evidence does not separate them.
 * - `expectation_unknown`: nobody knows what should happen here.
 * - `evidence_missing`: a needed measurement or frame did not arrive.
 * - `diverged`: a replay did not reach the state the lead was seen in.
 * - `infra`: a named service failed (`infra` says which and how).
 * - `app_unhealthy`: the app instance failed its health or start check.
 * - `not_applicable`: the question does not apply to this case.
 */
export const UNKNOWN_REASONS = [
  'not_read',
  'not_watched',
  'not_tracked',
  'no_prior',
  'gap_in_stream',
  'ambiguous',
  'expectation_unknown',
  'evidence_missing',
  'diverged',
  'infra',
  'app_unhealthy',
  'not_applicable',
] as const;
export const UnknownReason = named('UnknownReason', z.enum(UNKNOWN_REASONS));
export type UnknownReason = z.infer<typeof UnknownReason>;

/** How a service failed: it was down or erroring, out of budget, refused the key, or did not answer in time. */
export const UNKNOWN_INFRA_KINDS = ['outage', 'budget', 'auth', 'timeout'] as const;
/** The service behind an `infra` unknown and how it failed. */
export const UnknownInfra = named(
  'UnknownInfra',
  z.object({
    /** The name of the service, e.g. `vision`. */
    service: z.string().min(1).max(64),
    kind: z.enum(UNKNOWN_INFRA_KINDS),
  }),
);
export type UnknownInfra = z.infer<typeof UnknownInfra>;

/** Longest `detail` text. */
export const UNKNOWN_DETAIL_MAX = 500;
/** Longest chain of causes behind one unknown. `passOn` keeps the first cause when a chain would grow past it. */
export const MAX_CAUSE_DEPTH = 8;
/** Longest `source` of a known value. */
export const KNOWN_SOURCE_MAX = 64;

/** A value nobody knows, and why. */
export interface Unknown {
  known: false;
  reason: UnknownReason;
  /** For people only. No code branches on it (I4). */
  detail?: string | undefined;
  /** Present exactly when `reason` is `infra`. */
  infra?: UnknownInfra | undefined;
  /** The unknown this one was passed on from. The end of the chain is the first reason (I3). */
  cause?: Unknown | undefined;
}

/** A value somebody measured: how sure the measurement is (0 to 1) and who made it. */
export interface KnownValue<T> {
  known: true;
  value: T;
  confidence: number;
  source: string;
}

/** A value that may be unknown. */
export type Known<T> = KnownValue<T> | Unknown;

/** A key of the other side: it may not be there at all, so a record is never half known and half unknown. */
const absent = () => z.never().optional();

function causeDepth(u: Unknown): number {
  let depth = 0;
  for (let c = u.cause; c; c = c.cause) depth++;
  return depth;
}

/** The fields of an unknown, for a record that is an unknown plus fields of its own. Check it with `unknownRules`. */
export const unknownShape = {
  known: z.literal(false),
  reason: UnknownReason,
  detail: z.string().max(UNKNOWN_DETAIL_MAX).optional(),
  infra: UnknownInfra.optional(),
  get cause(): z.ZodOptional<z.ZodType<Unknown>> {
    return Unknown.optional();
  },
  value: absent(),
  confidence: absent(),
  source: absent(),
};

/** The rules of an unknown beyond its fields: infra details exactly for the reason `infra`, and a chain with an end. */
export function unknownRules(u: Pick<Unknown, 'reason' | 'infra' | 'cause'>, ctx: z.RefinementCtx): void {
  if (u.reason === 'infra' && !u.infra)
    ctx.addIssue({ code: 'custom', message: 'an infra unknown names the service and how it failed', path: ['infra'] });
  if (u.reason !== 'infra' && u.infra)
    ctx.addIssue({ code: 'custom', message: 'infra details belong to the reason infra only', path: ['infra'] });
  if (causeDepth({ known: false, ...u }) > MAX_CAUSE_DEPTH)
    ctx.addIssue({ code: 'custom', message: `a chain of causes holds at most ${MAX_CAUSE_DEPTH} unknowns`, path: ['cause'] });
}

export const Unknown: z.ZodType<Unknown> = named(
  'Unknown',
  z.object(unknownShape).superRefine(unknownRules),
  'A value nobody knows, and why',
);

/**
 * The schema of a `Known<T>` for a value schema: `Known(z.boolean())`. Nothing but the two shapes parses: no null, no
 * bare value, no known value without a confidence, no unknown that still carries a value.
 */
function knownSchema<T extends z.ZodType>(value: T): z.ZodType<Known<z.output<T>>, Known<z.input<T>>>;
function knownSchema(value: z.ZodType): z.ZodType {
  const KnownValue = z.object({
    known: z.literal(true),
    value,
    confidence: z.number().min(0).max(1),
    source: z.string().min(1).max(KNOWN_SOURCE_MAX),
    reason: absent(),
    detail: absent(),
    infra: absent(),
    cause: absent(),
  });
  return z.discriminatedUnion('known', [KnownValue, z.object(unknownShape).superRefine(unknownRules)]);
}
/** `Known(schema)`: the schema of a value that may be unknown. The type of what it parses is `Known<T>`. */
export const Known = knownSchema;

/** A known value. Throws on a confidence outside 0 to 1 or an empty source, so a wrong one is never sent. */
export function known<T>(value: T, confidence: number, source: string): KnownValue<T> {
  if (!(confidence >= 0 && confidence <= 1)) throw new RangeError(`a confidence is a number from 0 to 1, got ${confidence}`);
  if (source.length < 1 || source.length > KNOWN_SOURCE_MAX) throw new RangeError(`a source is 1 to ${KNOWN_SOURCE_MAX} characters`);
  return { known: true, value, confidence, source };
}

/** An unknown with a reason. An `infra` unknown is built with `infraUnknown`. */
export function unknown(reason: Exclude<UnknownReason, 'infra'>, detail?: string): Unknown {
  return detail === undefined ? { known: false, reason } : { known: false, reason, detail };
}

/** An unknown because a named service failed. */
export function infraUnknown(infra: UnknownInfra, detail?: string): Unknown {
  return detail === undefined ? { known: false, reason: 'infra', infra } : { known: false, reason: 'infra', detail, infra };
}

export function isUnknown<T>(k: Known<T>): k is Unknown {
  return k.known === false;
}

export function hasValue<T>(k: Known<T>): k is KnownValue<T> {
  return k.known === true;
}

/** The first unknown of a chain of causes: where the value was lost. */
export function firstCause(u: Unknown): Unknown {
  let first = u;
  while (first.cause) first = first.cause;
  return first;
}

/**
 * Answer unknown because of another unknown (I3): the new reason, with the one it came from as its cause. A consumer
 * that has nothing to add hands the unknown on as it is instead.
 */
export function passOn(from: Unknown, reason: Exclude<UnknownReason, 'infra'>, detail?: string): Unknown {
  const cause = causeDepth(from) + 1 > MAX_CAUSE_DEPTH ? firstCause(from) : from;
  return { ...unknown(reason, detail), cause };
}

/** Change a known value; an unknown is handed on untouched (I2, I3). */
export function mapKnown<T, U>(k: Known<T>, fn: (value: T) => U): Known<U> {
  return k.known ? { known: true, value: fn(k.value), confidence: k.confidence, source: k.source } : k;
}

/** What one device action was. Taken from the device call that was made, never derived from text. */
export const INPUT_KINDS = ['press', 'type', 'key', 'scroll', 'hover', 'drag', 'navigate', 'reload', 'wait'] as const;
export const InputKind = named('InputKind', z.enum(INPUT_KINDS));
export type InputKind = z.infer<typeof InputKind>;

// --- The contract test kit. Plain functions that return what they found, so any test runner can use them:
//   expect(fieldProblems(MyRecord)).toEqual([]);                          I1 (and the schema side of I2)
//   expect(unknownProblems(MyRecord, sample)).toEqual([]);                I2
//   expect(keepsFirstCause(myConsumer(recordWithUnknown), thatUnknown))   I3
//   expect(branchesOnDetail(myConsumer, recordWithDetail)).toBe(false);   I4

/** One thing the kit found. `path` is where: `steps[].located` in a schema, `steps[0].located` in a sample. */
export interface ContractProblem {
  path: string;
  rule: 'nullable' | 'default' | 'untyped' | 'sample_invalid' | 'no_known_field' | 'unknown_refused' | 'unknown_changed' | 'missing_filled';
  problem: string;
}

const NULLABLE = 'accepts null: a value that may be missing is a Known<T>';

/**
 * Walks a schema and lists every field that breaks I1 or the schema side of I2:
 * - `nullable`: the field accepts null. A value that may be missing is a `Known<T>`.
 * - `default`: the field turns a missing or invalid value into a value (a default, a fallback).
 * - `untyped`: the field accepts anything, null included. Name the paths that are meant to (a raw payload kept as it
 *   arrived) in `opaque`.
 */
export function fieldProblems(schema: z.core.$ZodType, opts: { opaque?: readonly string[] } = {}): ContractProblem[] {
  const out: ContractProblem[] = [];
  const add = (path: string, rule: ContractProblem['rule'], problem: string) => {
    if (!out.some((p) => p.path === path && p.rule === rule)) out.push({ path, rule, problem });
  };
  const open = new Set<z.core.$ZodType>();
  const walk = (s: z.core.$ZodType, path: string): void => {
    // A schema that contains itself is walked once per branch; its inner copy would only repeat the same findings.
    if (open.has(s)) return;
    open.add(s);
    if (s instanceof z.ZodNullable) {
      add(path, 'nullable', NULLABLE);
      walk(s.def.innerType, path);
    } else if (s instanceof z.ZodNull) add(path, 'nullable', NULLABLE);
    else if (s instanceof z.ZodLiteral) {
      if (s.def.values.some((v) => v === null)) add(path, 'nullable', NULLABLE);
    } else if (s instanceof z.ZodDefault || s instanceof z.ZodPrefault || s instanceof z.ZodCatch) {
      add(path, 'default', 'turns a missing or invalid value into a value: an unknown must stay an unknown');
      walk(s.def.innerType, path);
    } else if (s instanceof z.ZodAny || s instanceof z.ZodUnknown) {
      if (!opts.opaque?.includes(path))
        add(path, 'untyped', 'accepts anything, null included: give it a schema or list the path as opaque');
    } else if (s instanceof z.ZodOptional || s instanceof z.ZodNonOptional || s instanceof z.ZodReadonly || s instanceof z.ZodPromise)
      walk(s.def.innerType, path);
    else if (s instanceof z.ZodPipe) {
      walk(s.def.in, path);
      walk(s.def.out, path);
    } else if (s instanceof z.ZodLazy) walk(s.def.getter(), path);
    else if (s instanceof z.ZodArray) walk(s.def.element, `${path}[]`);
    else if (s instanceof z.ZodSet) walk(s.def.valueType, `${path}[]`);
    else if (s instanceof z.ZodTuple) {
      for (const [i, item] of s.def.items.entries()) walk(item, `${path}[${i}]`);
      if (s.def.rest) walk(s.def.rest, `${path}[]`);
    } else if (s instanceof z.ZodRecord || s instanceof z.ZodMap) walk(s.def.valueType, `${path}{}`);
    else if (s instanceof z.ZodUnion) for (const option of s.def.options) walk(option, path);
    else if (s instanceof z.ZodIntersection) {
      walk(s.def.left, path);
      walk(s.def.right, path);
    } else if (s instanceof z.ZodObject) {
      for (const [key, field] of Object.entries(s.def.shape)) walk(field, path === '' ? key : `${path}.${key}`);
      if (s.def.catchall) walk(s.def.catchall, `${path}{}`);
    }
    // Anything else (scalars, enums, never, transforms, custom checks) holds no field of its own.
    open.delete(s);
  };
  walk(schema, '');
  return out;
}

type Key = string | number;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const pathText = (path: readonly Key[]) =>
  path.reduce<string>((s, k) => (typeof k === 'number' ? `${s}[${k}]` : s === '' ? k : `${s}.${k}`), '');
const step = (v: unknown, k: Key): unknown => (Array.isArray(v) && typeof k === 'number' ? v[k] : isRecord(v) ? v[k] : undefined);
const at = (root: unknown, path: readonly Key[]): unknown => path.reduce(step, root);
const same = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isRecord(v)) return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .filter((k) => v[k] !== undefined)
      .map((k) => [k, sortKeys(v[k])]),
  );
}

/** A copy of `root` with the value at `path` replaced, or removed when `drop` is set (object keys only). */
function withAt(root: unknown, path: readonly Key[], value: unknown, drop = false): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  if (Array.isArray(root)) return root.map((v, i) => (i === head ? withAt(v, rest, value, drop) : v));
  const copy: Record<string, unknown> = isRecord(root) ? { ...root } : {};
  if (rest.length === 0 && drop) delete copy[head];
  else copy[head] = withAt(copy[head], rest, value, drop);
  return copy;
}

function walkValue(v: unknown, path: Key[], visit: (v: Record<string, unknown>, path: Key[]) => void): void {
  if (Array.isArray(v)) for (const [i, item] of v.entries()) walkValue(item, [...path, i], visit);
  else if (isRecord(v)) {
    visit(v, path);
    for (const [k, item] of Object.entries(v)) walkValue(item, [...path, k], visit);
  }
}

/**
 * Proves I2 on a schema with one valid sample that holds at least one known value. For every known value in the
 * sample it parses the sample again with that value replaced by an unknown, and then left out:
 * - `unknown_refused`: the schema takes a known value there but refuses an unknown.
 * - `unknown_changed`: the unknown came out different (rewritten, or given a value).
 * - `missing_filled`: a missing or null field came out with a value.
 * Every unknown already in the sample must come out as it went in too.
 */
export function unknownProblems(schema: z.ZodType, sample: unknown): ContractProblem[] {
  const base = schema.safeParse(sample);
  if (!base.success)
    return [{ path: '', rule: 'sample_invalid', problem: `the sample does not parse: ${base.error.issues[0]?.message ?? ''}` }];
  const knownAt: Key[][] = [];
  const unknownAt: Key[][] = [];
  walkValue(sample, [], (v, path) => {
    if (v.known === true && 'value' in v && path.length > 0) knownAt.push(path);
    if (v.known === false && typeof v.reason === 'string') unknownAt.push(path);
  });
  if (knownAt.length === 0)
    return [{ path: '', rule: 'no_known_field', problem: 'the sample holds no known value, so nothing was proved' }];

  const out: ContractProblem[] = [];
  const add = (path: readonly Key[], rule: ContractProblem['rule'], problem: string) => {
    if (!out.some((p) => p.path === pathText(path) && p.rule === rule)) out.push({ path: pathText(path), rule, problem });
  };
  for (const path of unknownAt)
    if (!same(at(base.data, path), at(sample, path))) add(path, 'unknown_changed', 'an unknown in the sample came out different');
  const probe: Unknown = { known: false, reason: 'not_read', detail: 'contract test' };
  for (const path of knownAt) {
    const swapped = schema.safeParse(withAt(sample, path, probe));
    if (!swapped.success)
      add(path, 'unknown_refused', `takes a known value but refuses an unknown: ${swapped.error.issues[0]?.message ?? ''}`);
    else if (!same(at(swapped.data, path), probe)) add(path, 'unknown_changed', 'an unknown went in and came out different');
    const inArray = typeof path.at(-1) === 'number';
    for (const variant of inArray ? [withAt(sample, path, null)] : [withAt(sample, path, undefined, true), withAt(sample, path, null)]) {
      const parsed = schema.safeParse(variant);
      if (parsed.success && at(parsed.data, path) != null) add(path, 'missing_filled', 'a missing value went in and a value came out');
    }
  }
  return out;
}

/**
 * I3: is `answer` an unknown whose chain of causes ends in the first cause of `from` (same reason, same service)?
 * `answer` is what a consumer returned for an input that held `from`: an unknown, or a record shaped like one.
 */
export function keepsFirstCause(answer: unknown, from: Unknown): boolean {
  if (!isRecord(answer) || answer.known !== false || typeof answer.reason !== 'string') return false;
  let end = answer;
  for (let depth = 0; isRecord(end.cause) && depth <= MAX_CAUSE_DEPTH; depth++) end = end.cause;
  const first = firstCause(from);
  return end.reason === first.reason && same(end.infra, first.infra);
}

/** A copy of a record with every `detail` text changed by `fn`, or left out when `fn` gives nothing. */
function mapDetails(v: unknown, fn: (detail: string) => string | undefined): unknown {
  if (Array.isArray(v)) return v.map((item) => mapDetails(item, fn));
  if (!isRecord(v)) return v;
  const copy: Record<string, unknown> = {};
  for (const [k, item] of Object.entries(v)) {
    if (k === 'detail' && typeof item === 'string') {
      const next = fn(item);
      if (next !== undefined) copy[k] = next;
    } else copy[k] = mapDetails(item, fn);
  }
  return copy;
}

/**
 * I4: does `consumer` decide anything by a `detail` text? Runs it on `input`, on `input` with every detail replaced
 * by other text, and on `input` without details, and compares the three answers with their own details left out.
 * Throws when `input` holds no detail, because then nothing was proved.
 */
export function branchesOnDetail<I>(consumer: (input: I) => unknown, input: I): boolean;
export function branchesOnDetail(consumer: (input: unknown) => unknown, input: unknown): boolean {
  let details = 0;
  mapDetails(input, (d) => {
    details++;
    return d;
  });
  if (details === 0) throw new Error('the input holds no detail text, so it cannot show whether the consumer reads one');
  const strip = (v: unknown) => mapDetails(v, () => undefined);
  const answer = strip(consumer(input));
  const reworded = strip(consumer(mapDetails(input, (d) => `${[...d].reverse().join('')} (reworded)`)));
  const bare = strip(consumer(strip(input)));
  return !same(answer, reworded) || !same(answer, bare);
}
