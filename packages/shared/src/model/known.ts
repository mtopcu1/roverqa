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
/** Most causes behind one unknown. `passOn` keeps the first cause when a chain would grow past it. */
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

/** The rule of an unknown beyond its fields: infra details exactly for the reason `infra`. */
export function unknownRules(u: Pick<Unknown, 'reason' | 'infra'>, ctx: z.RefinementCtx): void {
  if (u.reason === 'infra' && !u.infra)
    ctx.addIssue({ code: 'custom', message: 'an infra unknown names the service and how it failed', path: ['infra'] });
  if (u.reason !== 'infra' && u.infra)
    ctx.addIssue({ code: 'custom', message: 'infra details belong to the reason infra only', path: ['infra'] });
}

const unknownObject = (cause: z.ZodOptional<z.ZodType<Unknown>>) =>
  z
    .object({
      known: z.literal(false),
      reason: UnknownReason,
      detail: z.string().max(UNKNOWN_DETAIL_MAX).optional(),
      infra: UnknownInfra.optional(),
      cause,
      value: absent(),
      confidence: absent(),
      source: absent(),
    })
    .superRefine(unknownRules);

// The chain of causes is a fixed number of levels, not a schema that contains itself: a chain that is too long is
// refused at its last allowed level, without reading (or recursing into) the rest of it.
const END_OF_CHAIN = z.never({ error: `an unknown has at most ${MAX_CAUSE_DEPTH} causes behind it` }).optional();
let causeLevel = unknownObject(END_OF_CHAIN);
for (let level = 1; level < MAX_CAUSE_DEPTH; level++) causeLevel = unknownObject(causeLevel.optional());
const UnknownObject = named('Unknown', unknownObject(causeLevel.optional()), 'A value nobody knows, and why');

export const Unknown: z.ZodType<Unknown> = UnknownObject;
/** The fields of an unknown, for a record that is an unknown plus fields of its own. Check it with `unknownRules`. */
export const unknownShape = UnknownObject.shape;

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
  return z.discriminatedUnion('known', [KnownValue, UnknownObject]);
}
/** `Known(schema)`: the schema of a value that may be unknown. The type of what it parses is `Known<T>`. */
export const Known = knownSchema;

/** A known value. Throws on a confidence outside 0 to 1 or an empty source, so a wrong one is never sent. */
export function known<T>(value: T, confidence: number, source: string): KnownValue<T> {
  if (!(confidence >= 0 && confidence <= 1)) throw new RangeError(`a confidence is a number from 0 to 1, got ${confidence}`);
  if (source.length < 1 || source.length > KNOWN_SOURCE_MAX) throw new RangeError(`a source is 1 to ${KNOWN_SOURCE_MAX} characters`);
  return { known: true, value, confidence, source };
}

/** A detail that fits a record: text for people may be cut, it decides nothing (I4). */
const fit = (detail: string) => {
  if (detail.length <= UNKNOWN_DETAIL_MAX) return detail;
  // Cut by character, not by code unit, so the text never ends in half a character.
  let cut = '';
  for (const ch of detail) {
    if (cut.length + ch.length > UNKNOWN_DETAIL_MAX - 3) break;
    cut += ch;
  }
  return `${cut}...`;
};

/** An unknown with a reason. An `infra` unknown is built with `infraUnknown`. A detail that is too long is cut. */
export function unknown(reason: Exclude<UnknownReason, 'infra'>, detail?: string): Unknown {
  return detail === undefined ? { known: false, reason } : { known: false, reason, detail: fit(detail) };
}

/** An unknown because a named service failed. Throws on a service or kind the schema would refuse. */
export function infraUnknown(infra: UnknownInfra, detail?: string): Unknown {
  const checked = UnknownInfra.parse(infra);
  return detail === undefined
    ? { known: false, reason: 'infra', infra: checked }
    : { known: false, reason: 'infra', detail: fit(detail), infra: checked };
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
const UNTYPED = 'accepts anything, null included: give it a schema or list the path as opaque';
const DEFAULT = 'turns a missing or invalid value into a value: an unknown must stay an unknown';
/** Deeper than any record: stops a schema that builds a new copy of itself on every visit. */
const MAX_WALK_DEPTH = 64;
/** More schema nodes than any record has: a walk that passes it is refused, never cut short in silence. */
const MAX_WALK_NODES = 20_000;

/**
 * Walks a schema and lists every field that breaks I1 or the schema side of I2:
 * - `nullable`: the field accepts null. A value that may be missing is a `Known<T>`.
 * - `default`: the field turns a missing or invalid value into a value (a default, a fallback, a coercion).
 * - `untyped`: the field accepts anything, null included (any, unknown, a custom check, a preprocess step, the extra
 *   keys of a loose object). Name the paths that are meant to (a raw payload kept as it arrived) in `opaque`; the
 *   extra keys of a loose object are the path `<object>{}`.
 * It reads what a schema accepts, not what a transform function returns: a transform that answers null is not seen.
 * Throws on a schema too large to walk, so a walk that was cut short never reads as "no problem".
 */
export function fieldProblems(schema: z.ZodType, opts: { opaque?: readonly string[] } = {}): ContractProblem[] {
  const out: ContractProblem[] = [];
  const add = (path: string, rule: ContractProblem['rule'], problem: string) => {
    if (!out.some((p) => p.path === path && p.rule === rule)) out.push({ path, rule, problem });
  };
  const untyped = (path: string) => {
    if (!opts.opaque?.includes(path)) add(path, 'untyped', UNTYPED);
  };
  const open = new Set<z.core.$ZodType>();
  let visited = 0;
  const walk = (s: z.core.$ZodType, path: string, depth: number): void => {
    // A schema that contains itself is walked once per branch; its inner copy would only repeat the same findings.
    if (open.has(s) || depth > MAX_WALK_DEPTH) return;
    if (++visited > MAX_WALK_NODES)
      throw new Error(`the schema has more than ${MAX_WALK_NODES} nodes (does a lazy schema build a new copy of itself on every visit?)`);
    open.add(s);
    const next = (inner: z.core.$ZodType, at = path) => walk(inner, at, depth + 1);
    if (s instanceof z.ZodNullable) {
      add(path, 'nullable', NULLABLE);
      next(s.def.innerType);
    } else if (s instanceof z.ZodNull) add(path, 'nullable', NULLABLE);
    else if (s instanceof z.ZodLiteral) {
      if (s.def.values.some((v) => v === null)) add(path, 'nullable', NULLABLE);
    } else if (s instanceof z.ZodDefault || s instanceof z.ZodPrefault || s instanceof z.ZodCatch) {
      add(path, 'default', DEFAULT);
      next(s.def.innerType);
    } else if (s instanceof z.ZodAny || s instanceof z.ZodUnknown || s instanceof z.ZodCustom || s instanceof z.ZodTransform) untyped(path);
    else if (
      s instanceof z.ZodOptional ||
      s instanceof z.ZodExactOptional ||
      s instanceof z.ZodNonOptional ||
      s instanceof z.ZodReadonly ||
      s instanceof z.ZodPromise
    )
      next(s.def.innerType);
    else if (s instanceof z.ZodPipe) {
      // `schema.transform(fn)` is a pipe into a transform: what it accepts is its input side. A pipe that starts
      // with a transform (a preprocess step) accepts anything.
      next(s.def.in);
      if (!(s.def.out instanceof z.ZodTransform)) next(s.def.out);
    } else if (s instanceof z.ZodLazy) next(s.def.getter());
    else if (s instanceof z.ZodArray) next(s.def.element, `${path}[]`);
    else if (s instanceof z.ZodSet) next(s.def.valueType, `${path}[]`);
    else if (s instanceof z.ZodTuple) {
      for (const [i, item] of s.def.items.entries()) next(item, `${path}[${i}]`);
      if (s.def.rest) next(s.def.rest, `${path}[]`);
    } else if (s instanceof z.ZodRecord) next(s.def.valueType, `${path}{}`);
    else if (s instanceof z.ZodMap) {
      next(s.def.keyType, `${path}{key}`);
      next(s.def.valueType, `${path}{}`);
    } else if (s instanceof z.ZodUnion) for (const option of s.def.options) next(option);
    else if (s instanceof z.ZodIntersection) {
      next(s.def.left);
      next(s.def.right);
    } else if (s instanceof z.ZodObject) {
      for (const [key, field] of Object.entries(s.def.shape)) next(field, path === '' ? key : `${path}.${key}`);
      if (s.def.catchall) next(s.def.catchall, `${path}{}`);
    } else if (
      (s instanceof z.ZodNumber ||
        s instanceof z.ZodString ||
        s instanceof z.ZodBoolean ||
        s instanceof z.ZodBigInt ||
        s instanceof z.ZodDate) &&
      s.def.coerce
    )
      add(path, 'default', DEFAULT);
    // Anything else (scalars, enums, never) holds no field of its own.
    open.delete(s);
  };
  walk(schema, '', 0);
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

/** One unknown per reason, and one passed on from another: a schema must hand each of them through as it is. */
const PROBES: readonly Unknown[] = [
  ...UNKNOWN_REASONS.filter((r) => r !== 'infra').map((r) => unknown(r, 'contract test')),
  infraUnknown({ service: 'contract_test', kind: 'outage' }, 'contract test'),
  passOn(infraUnknown({ service: 'contract_test', kind: 'budget' }), 'evidence_missing', 'contract test'),
];

/**
 * Proves I2 on a schema with one valid sample that holds at least one known value. For every known value in the
 * sample it parses the sample again with that value replaced by an unknown (one per reason, one with a cause), and
 * then left out:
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
  for (const path of knownAt) {
    for (const probe of PROBES) {
      const swapped = schema.safeParse(withAt(sample, path, probe));
      if (!swapped.success)
        add(
          path,
          'unknown_refused',
          `takes a known value but refuses an unknown (${probe.reason}): ${swapped.error.issues[0]?.message ?? ''}`,
        );
      else if (!same(at(swapped.data, path), probe))
        add(path, 'unknown_changed', `an unknown (${probe.reason}) went in and came out different`);
    }
    const inArray = typeof path.at(-1) === 'number';
    for (const variant of inArray
      ? [withAt(sample, path, null), withAt(sample, path, undefined)]
      : [withAt(sample, path, undefined, true), withAt(sample, path, null)]) {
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
  const parsed = Unknown.safeParse(answer);
  if (!parsed.success) return false;
  const end = firstCause(parsed.data);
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

/** Throws on an answer the kit cannot compare by value (a function, a Map, a Set, a class instance). */
function plain(v: unknown, where = 'answer'): void {
  if (Array.isArray(v)) for (const [i, item] of v.entries()) plain(item, `${where}[${i}]`);
  else if (typeof v === 'function') throw new TypeError(`${where} is a function: the kit compares plain records`);
  else if (typeof v === 'object' && v !== null) {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new TypeError(`${where} is not a plain record: the kit compares plain records`);
    for (const [k, item] of Object.entries(v)) plain(item, `${where}.${k}`);
  }
}

/**
 * I4: does `consumer` decide anything by a `detail` text? Runs it on `input`, on `input` with every detail replaced
 * by other text, and on `input` without details, and compares the three answers with their own details left out.
 * The consumer may be async. Throws when `input` holds no detail, because then nothing was proved, and when an answer
 * is not a plain record (it could not be compared).
 */
export async function branchesOnDetail<I>(consumer: (input: I) => unknown, input: I): Promise<boolean>;
export async function branchesOnDetail(consumer: (input: unknown) => unknown, input: unknown): Promise<boolean> {
  let details = 0;
  mapDetails(input, (d) => {
    details++;
    return d;
  });
  if (details === 0) throw new Error('the input holds no detail text, so it cannot show whether the consumer reads one');
  const strip = (v: unknown) => mapDetails(v, () => undefined);
  // Other text of the same length, so a consumer that checks its input still accepts it.
  const reword = (d: string) => (/[^x]/.test(d) ? 'x' : 'y').repeat(d.length);
  const run = async (given: unknown) => {
    const answer: unknown = await consumer(given);
    plain(answer);
    return strip(answer);
  };
  const answer = await run(input);
  const reworded = await run(mapDetails(input, reword));
  const bare = await run(strip(input));
  return !same(answer, reworded) || !same(answer, bare);
}
