// Records of what the agent did (docs/reference/engine-contract.md). The agent writes them, control keeps and forwards
// them, an engine reads them. One device action is one `Input`; an `Act` is the span of inputs one decision of the brain
// led to; a `Report` is what the agent said it saw; an `AttemptEnd` closes one replay of a plan. None of them carries a
// conclusion: what a stream of records means is for the checker to decide.
//
// The rules these records follow:
// - I5: one device action is one input, and its kind is the device call that ran, never read from text.
// - I6: in one stream the `before` frame of input n + 1 is the `after` frame of input n. A break is a `Gap` record.
// - I7: a reaction time that includes the agent's own work is `at_most`, never `measured`.
// - I8: every device action leaves an input, whatever caused it (`cause`).
// - I9: order inside a stream is `seq`; between streams it is `acted_at`, then the stream id.
import { z } from 'zod';
import { named, Timestamp } from '../common.js';
import {
  ActId,
  AppInstanceId,
  AssignmentId,
  AttemptId,
  ElementId,
  FrameHash,
  InputId,
  MeasurementId,
  PlanId,
  ReportId,
  StreamId,
} from '../ids.js';
import { InputKind, Known, UNKNOWN_DETAIL_MAX, UnknownInfra, UnknownReason, unknownRules } from '../model/known.js';

/** Longest text a person or the brain wrote into a record. */
export const RECORD_TEXT_MAX = 4000;
const Text = z.string().min(1).max(RECORD_TEXT_MAX);
const Seq = z.number().int().min(0);
const Ms = z.number().min(0);
const Point = z.object({ x: z.number(), y: z.number() });

/** Why something is missing: a reason from the shared list, words for people, and the service when one failed. */
const why = {
  reason: UnknownReason,
  /** For people. No code branches on it. */
  detail: z.string().max(UNKNOWN_DETAIL_MAX).optional(),
  /** Present exactly when `reason` is `infra`. */
  infra: UnknownInfra.optional(),
};

// ---------------------------------------------------------------------------------------------------------------------
// Reaction times

/** A time span the agent clocked, and whether the agent's own work (capture, comparing, waiting on itself) is in it. */
export interface ClockedSpan {
  ms: number;
  includes_agent_work: boolean;
}

/** A time the app alone took. The brand keeps a plain number out: build it with `measuredReaction` or `reactionFrom`. */
const MeasuredMs = Ms.brand<'MeasuredMs'>();
const Measured = z.object({ type: z.literal('measured'), ms: MeasuredMs });

/**
 * How the screen reacted to one input.
 * - `measured`: the app took this long, and nothing of the agent's own work is in the number.
 * - `at_most`: the app took this long or less; the number includes work of the agent.
 * - `none_within`: the agent watched for this long and saw no reaction.
 * - `not_watched`: nobody measured, with the reason.
 */
export const InputReaction = named(
  'InputReaction',
  z.discriminatedUnion('type', [
    Measured,
    z.object({ type: z.literal('at_most'), ms: Ms }),
    z.object({ type: z.literal('none_within'), ms: Ms }),
    z.object({ type: z.literal('not_watched'), ...why }).superRefine(unknownRules),
  ]),
);
export type InputReaction = z.infer<typeof InputReaction>;

/** A measured reaction. Only a span without agent work is accepted, by the type and again when it runs. */
export function measuredReaction(span: { ms: number; includes_agent_work: false }): InputReaction {
  const flag: unknown = span.includes_agent_work;
  if (flag !== false) throw new RangeError('only a time known to be free of agent work is measured; this one is at most');
  return Measured.parse({ type: 'measured', ms: span.ms });
}

/**
 * The reaction a clocked span stands for: measured when the app alone took the time, at most otherwise (I7). A span
 * that does not say whether agent work is in it is at most.
 */
export function reactionFrom(span: ClockedSpan): InputReaction {
  const flag: unknown = span.includes_agent_work;
  if (flag === false) return measuredReaction({ ms: span.ms, includes_agent_work: false });
  return InputReaction.parse({ type: 'at_most', ms: span.ms });
}

/** The earliest the reaction can have come, in ms. Nothing for one nobody watched. */
function earliest(r: InputReaction): number | undefined {
  if (r.type === 'not_watched') return undefined;
  return r.type === 'at_most' ? 0 : r.ms;
}

/** The latest the reaction can have come, in ms. Nothing for one nobody watched; no limit for one that never came. */
function latest(r: InputReaction): number | undefined {
  if (r.type === 'not_watched') return undefined;
  return r.type === 'none_within' ? Number.POSITIVE_INFINITY : r.ms;
}

// ---------------------------------------------------------------------------------------------------------------------
// Input and act

/** Why the device action ran. Every action leaves an input, also a retry, a route step, a probe or a setup step (I8). */
const InputCause = z.discriminatedUnion('type', [
  z.object({ type: z.literal('brain') }),
  z.object({ type: z.literal('retry_of'), input: InputId, reason: Text }),
  z.object({ type: z.literal('route'), edge: z.string().min(1).max(300) }),
  z.object({ type: z.literal('probe') }),
  z.object({ type: z.literal('setup') }),
]);

/** Where an input went. The element id is copied from an assignment when there was one; the agent never makes one up. */
export const InputTarget = named(
  'InputTarget',
  z.object({
    point: Point.optional(),
    element_id: Known(ElementId).optional(),
    /** The words the brain used for the target. */
    said: Text.optional(),
  }),
);
export type InputTarget = z.infer<typeof InputTarget>;

/** What an input carried. `masked` says the text stands for a secret and is a placeholder, not the secret. */
export const InputValue = named(
  'InputValue',
  z.object({
    text: z.string().max(RECORD_TEXT_MAX).optional(),
    key: z.string().min(1).max(64).optional(),
    delta: Point.optional(),
    url: z.string().min(1).max(RECORD_TEXT_MAX).optional(),
    masked: z.boolean(),
  }),
);
export type InputValue = z.infer<typeof InputValue>;

/** One device action: what ran, on what, between which two frames, how the screen reacted, and why it ran. */
export const Input = named(
  'Input',
  z
    .object({
      id: InputId,
      stream: StreamId,
      /** Position in the stream: starts at 0, no holes. */
      seq: Seq,
      act_id: ActId,
      kind: InputKind,
      target: InputTarget,
      value: InputValue.optional(),
      frames: z.object({ before: FrameHash, after: FrameHash }),
      reaction: z.object({ first: InputReaction, settled: InputReaction }),
      cause: InputCause,
      environment: z.object({
        viewport: z.object({ w: z.number().int().positive(), h: z.number().int().positive() }),
        theme: z.string().min(1).max(64).optional(),
        user: z.string().min(1).max(200).optional(),
        app_instance: AppInstanceId,
      }),
      /** The agent's clock. Only for ordering between streams. */
      acted_at: Timestamp,
    })
    .superRefine((input, ctx) => {
      const first = earliest(input.reaction.first);
      const settled = latest(input.reaction.settled);
      if (first !== undefined && settled !== undefined && first > settled)
        ctx.addIssue({ code: 'custom', path: ['reaction', 'settled'], message: 'the screen cannot settle before it first reacts' });
    }),
);
export type Input = z.infer<typeof Input>;

/** One decision of the brain and the span of inputs it led to. No frames, no outcome. */
export const Act = named(
  'Act',
  z
    .object({
      id: ActId,
      stream: StreamId,
      first_seq: Seq,
      last_seq: Seq,
      said: z.object({ instruction: Text, thought: Text.optional() }),
      assignment_id: AssignmentId.optional(),
    })
    .refine((act) => act.first_seq <= act.last_seq, { path: ['last_seq'], message: 'last_seq is before first_seq' }),
);
export type Act = z.infer<typeof Act>;

// ---------------------------------------------------------------------------------------------------------------------
// Gap and rejected

/**
 * Says that the stream broke after input `after_seq` and why. `after_seq` is the last input that was sent before the
 * break (-1: none was), not the last one that was lost.
 */
export const Gap = named('Gap', z.object({ stream: StreamId, after_seq: z.number().int().min(-1), ...why }).superRefine(unknownRules));
export type Gap = z.infer<typeof Gap>;

/** A record that did not pass its schema, sent on as it was instead of being repaired or dropped. */
export const Rejected = named(
  'Rejected',
  z.object({
    stream: StreamId,
    /** The kind of record it was meant to be. */
    kind: z.string().min(1).max(64),
    reason: Text,
    /** The record as it was. Opaque: nothing reads into it. */
    raw: z.unknown().refine((raw) => raw !== undefined, 'raw is required'),
  }),
);
export type Rejected = z.infer<typeof Rejected>;

// ---------------------------------------------------------------------------------------------------------------------
// Measurement, report, attempt end

export const MEASUREMENT_INSTRUMENTS = ['vision_question', 'pixel_probe', 'timing'] as const;

/**
 * One question asked of one or more frames and its answer. An answer that is not a clear yes, no or value is an
 * unknown: `ambiguous` for an unclear reading, `infra` for a call that failed.
 */
export const Measurement = named(
  'Measurement',
  z.object({
    id: MeasurementId,
    instrument: z.enum(MEASUREMENT_INSTRUMENTS),
    question: Text,
    frames: z.array(FrameHash).min(1),
    answer: Known(z.union([z.enum(['yes', 'no']), z.object({ value: z.union([z.number(), Text]) })])),
  }),
);
export type Measurement = z.infer<typeof Measurement>;

/** What the agent says it saw at one input, with what it measured. A claim to check, not a finding. */
export const Report = named(
  'Report',
  z.object({
    id: ReportId,
    stream: StreamId,
    at_input: InputId,
    said: z.object({ what: Text, expected: Text }),
    measurements: z.array(Measurement),
  }),
);
export type Report = z.infer<typeof Report>;

/**
 * The end of one replay of a plan: which inputs each step took, whether its target was located, where it stopped.
 * It has no outcome: whether the replay showed the defect is decided by the checker from the records.
 */
export const AttemptEnd = named(
  'AttemptEnd',
  z
    .object({
      attempt_id: AttemptId,
      plan_id: PlanId,
      stream: StreamId,
      steps: z.array(z.object({ step: Seq, input_ids: z.array(InputId), located: Known(z.boolean()) })),
      ended: z.discriminatedUnion('type', [
        z.object({ type: z.literal('completed') }),
        z.object({ type: z.literal('stopped_at'), step: Seq, ...why }).superRefine(unknownRules),
      ]),
      measurements: z.array(Measurement),
      /** Never sent. Declared so that an attempt that claims an outcome is refused instead of read without it. */
      outcome: z.never({ error: 'an attempt end carries no outcome' }).optional(),
    })
    .superRefine((end, ctx) => {
      const steps = end.steps.map((s) => s.step);
      if (new Set(steps).size !== steps.length)
        ctx.addIssue({ code: 'custom', path: ['steps'], message: 'a step is in an attempt end once' });
      if (end.ended.type === 'stopped_at' && !steps.includes(end.ended.step))
        ctx.addIssue({ code: 'custom', path: ['ended', 'step'], message: 'the attempt has no such step' });
    }),
);
export type AttemptEnd = z.infer<typeof AttemptEnd>;

// ---------------------------------------------------------------------------------------------------------------------
// A stream of records and its order

/** One record of a stream, as it travels. */
export const StreamRecord = named(
  'StreamRecord',
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('input'), input: Input }),
    z.object({ type: z.literal('act'), act: Act }),
    z.object({ type: z.literal('report'), report: Report }),
    z.object({ type: z.literal('attempt_end'), attempt_end: AttemptEnd }),
    z.object({ type: z.literal('gap'), gap: Gap }),
    z.object({ type: z.literal('rejected'), rejected: Rejected }),
  ]),
);
export type StreamRecord = z.infer<typeof StreamRecord>;

/** How far one stream has come: what a check needs to go on with the next batch. */
export interface StreamState {
  stream: StreamId;
  /** The last input seen. -1 before the first. */
  last_seq: number;
  /** The `after` frame of that input. Absent before the first. */
  last_after?: FrameHash;
  /** A gap record came after that input, so the next input may skip numbers and start on another frame. */
  gap: boolean;
  /** The attempt in this stream has ended. */
  ended: boolean;
  /** The inputs no act has closed yet. An act is written after its last input, so it may come in a later batch. */
  open: { seq: number; act_id: ActId }[];
  /** The acts that have closed. An input that names one of them comes too late. */
  closed_acts: ActId[];
}

/**
 * What is wrong with the order of a stream.
 * - `seq_hole`: an input skips numbers and no gap record says so.
 * - `seq_repeat`: an input comes again or goes back.
 * - `frame_break`: an input does not start on the frame the one before ended on, and no gap record says so.
 * - `gap_misplaced`: a gap record names another place than the end of what was sent.
 * - `after_end`: an input follows the end of the attempt.
 * - `outside_act`: an input and the span of an act disagree, or an input names an act that has closed.
 */
export interface StreamProblem {
  stream: StreamId;
  seq: number;
  rule: 'seq_hole' | 'seq_repeat' | 'frame_break' | 'gap_misplaced' | 'after_end' | 'outside_act';
  /** For people. */
  problem: string;
}

type Found = Omit<StreamProblem, 'stream' | 'seq'>;

function inputProblem(input: Input, state: StreamState): Found | undefined {
  if (state.ended) return { rule: 'after_end', problem: 'an input follows the end of the attempt' };
  if (input.seq <= state.last_seq) return { rule: 'seq_repeat', problem: `seq ${input.seq} came after seq ${state.last_seq}` };
  const next = state.last_seq + 1;
  if (!state.gap && input.seq !== next)
    return { rule: 'seq_hole', problem: `expected ${next}, got ${input.seq}, and no gap record explains it` };
  if (!state.gap && state.last_after !== undefined && input.frames.before !== state.last_after)
    return { rule: 'frame_break', problem: 'the before frame is not the after frame of the input before, and no gap record explains it' };
  if (state.closed_acts.includes(input.act_id))
    return { rule: 'outside_act', problem: `the input names act ${input.act_id}, which has closed` };
  return undefined;
}

/** Closes an act: the open inputs in its span, and no others, must name it. */
function closeAct(act: Act, state: StreamState): StreamProblem[] {
  const problems: StreamProblem[] = [];
  const still: StreamState['open'] = [];
  for (const open of state.open) {
    const inSpan = act.first_seq <= open.seq && open.seq <= act.last_seq;
    const names = open.act_id === act.id;
    if (!inSpan && !names) still.push(open);
    else if (inSpan !== names)
      problems.push({
        stream: act.stream,
        seq: open.seq,
        rule: 'outside_act',
        problem: names
          ? `the input names act ${act.id} and is not in its span`
          : `the input is in the span of act ${act.id} and names another act`,
      });
  }
  state.open = still;
  state.closed_acts.push(act.id);
  return problems;
}

/**
 * Checks the order of a batch of records, stream by stream (I5, I6), and says how far each stream has come. Pass the
 * states of the last check as `from` to go on where it stopped: the result is the same wherever a stream is cut into
 * batches. A hole or a break is reported once and the stream goes on from that input; an input that repeats, or
 * follows the end, does not move its stream. An act is checked when it arrives, after its inputs.
 */
export function checkStreams(
  records: readonly StreamRecord[],
  from: readonly StreamState[] = [],
): { problems: StreamProblem[]; states: StreamState[] } {
  const states = new Map<StreamId, StreamState>(from.map((s) => [s.stream, { ...s, open: [...s.open], closed_acts: [...s.closed_acts] }]));
  const stateOf = (stream: StreamId): StreamState => {
    const state = states.get(stream) ?? { stream, last_seq: -1, gap: false, ended: false, open: [], closed_acts: [] };
    states.set(stream, state);
    return state;
  };
  const problems: StreamProblem[] = [];
  for (const record of records) {
    if (record.type === 'input') {
      const { input } = record;
      const state = stateOf(input.stream);
      const found = inputProblem(input, state);
      if (found) problems.push({ stream: input.stream, seq: input.seq, ...found });
      if (found?.rule === 'seq_repeat' || found?.rule === 'after_end') continue;
      state.last_seq = input.seq;
      state.last_after = input.frames.after;
      state.gap = false;
      if (found?.rule !== 'outside_act') state.open.push({ seq: input.seq, act_id: input.act_id });
    } else if (record.type === 'act') {
      problems.push(...closeAct(record.act, stateOf(record.act.stream)));
    } else if (record.type === 'gap') {
      const { gap } = record;
      const state = stateOf(gap.stream);
      if (gap.after_seq === state.last_seq) state.gap = true;
      else
        problems.push({
          stream: gap.stream,
          seq: gap.after_seq,
          rule: 'gap_misplaced',
          problem: `the gap is after input ${gap.after_seq}, the stream is at ${state.last_seq}`,
        });
    } else if (record.type === 'attempt_end') {
      stateOf(record.attempt_end.stream).ended = true;
    }
  }
  return { problems, states: [...states.values()] };
}

/** The order problems of a batch of records. Empty for a sound stream. */
export function streamProblems(records: readonly StreamRecord[], from: readonly StreamState[] = []): StreamProblem[] {
  return checkStreams(records, from).problems;
}
