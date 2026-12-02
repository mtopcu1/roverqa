// The input records (docs/reference/engine-contract.md#records): the hands write one `Input` for every device action
// they make, group the inputs of one decision of the brain into an `Act`, and keep the stream in order.
//
// - The kind of an input is the device action that ran (`inputKindOf`), never read from the words of an instruction.
// - In a stream, an input starts on the frame the one before ended on. When it does not (the screen changed with no
//   input of the agent, a device action could not be recorded), a `Gap` record says so before the next input.
// - A reaction time that includes work of the agent is `at_most`, never `measured` (`reactionFrom`).
// - An input that does not pass the contract is sent as `Rejected`, never dropped and never repaired.
import {
  Act as ActRecord,
  type AssignmentId,
  CRED_REF_PATTERN,
  type ElementId,
  Input,
  type InputId,
  type InputKind,
  type InputReaction,
  type InputTarget,
  type InputValue,
  type Known,
  newRecordId,
  RECORD_TEXT_MAX,
  reactionFrom,
  StreamId,
  type StreamRecord,
  type UnknownReason,
} from '@roverqa/shared';
import type { Shot } from './types.js';

/** The device actions the hands know, by the name the device gives them, and the kind of input each one is. */
const DEVICE_KINDS: Readonly<Record<string, InputKind>> = {
  Tap: 'press',
  DoubleClick: 'press',
  RightClick: 'press',
  LongPress: 'press',
  Hover: 'hover',
  Input: 'type',
  ClearInput: 'type',
  KeyboardPress: 'key',
  Scroll: 'scroll',
  DragAndDrop: 'drag',
  Swipe: 'drag',
  GoBack: 'navigate',
  Navigate: 'navigate',
  Reload: 'reload',
  Sleep: 'wait',
};

/** The kind of input a device action is. Null for a name the hands do not know: such an action is never guessed at. */
export function inputKindOf(device: string): InputKind | null {
  return Object.hasOwn(DEVICE_KINDS, device) ? (DEVICE_KINDS[device] ?? null) : null;
}

/** Why a device action ran (the `cause` of an input). */
export type InputCause = Input['cause'];

/** Where the inputs of a stream were made. */
export interface InputEnvironment {
  viewport: { w: number; h: number };
  theme?: string;
  user?: string;
  app_instance: string;
}

/** One device action as the hands made it, before it is a record. */
export interface InputDraft {
  /** The device action's name as the device gives it ("Tap", "Scroll", "GoBack"); null when the device did not say. */
  device: string | null;
  point?: readonly [number, number] | null;
  /** The words the brain or its planner used for the target. */
  said?: string | null;
  /** Copied from the assignment the input was made for; the hands never make one up. */
  elementId?: Known<ElementId>;
  text?: string | null;
  key?: string | null;
  delta?: { x: number; y: number } | null;
  url?: string | null;
  /** The screen right before the action and the screen it left; null when no frame was taken. */
  before: Shot | null;
  after: Shot | null;
  reaction: { first: InputReaction; settled: InputReaction };
  cause: InputCause;
  /** When the action reached the app (ms since the epoch, the agent's clock). */
  at: number;
}

export interface InputRecorderOptions {
  stream: string;
  /** Where the next input is made (the viewport can change during a session). */
  environment: () => InputEnvironment;
  /** Where the records go, in the order they are written. */
  send: (record: StreamRecord) => void;
  /** Keeps a frame an input names, so it can be fetched by its hash. */
  store: (shot: Shot) => void;
  /** Did the screen change between two frames? The hands' own measurement; default: the frames differ byte for byte. */
  changed?: (a: Buffer, b: Buffer) => boolean;
  /** Masks secrets in the words of the brain before they are written. */
  mask?: (text: string) => string;
  log?: (msg: string) => void;
}

/** No reaction seen while the agent watched for `ms`. */
export const noneWithin = (ms: number): InputReaction => ({ type: 'none_within', ms: Math.max(0, Math.round(ms)) });
/** Nobody watched. */
export const notWatched = (detail: string): InputReaction => ({ type: 'not_watched', reason: 'not_watched', detail });
/** A reaction after `ms`: measured when the time is free of the agent's own work, at most otherwise. */
export const reactedAfter = (ms: number, includesAgentWork: boolean): InputReaction =>
  reactionFrom({ ms: Math.max(0, Math.round(ms)), includes_agent_work: includesAgentWork });

/** A text that fits a record. Cut text stays the brain's words; it decides nothing. */
function fit(text: string): string {
  return text.length <= RECORD_TEXT_MAX ? text : `${text.slice(0, RECORD_TEXT_MAX - 3)}...`;
}

const hasCredRef = (text: string) => new RegExp(CRED_REF_PATTERN.source).test(text);

/** The inputs one decision of the brain led to. Close it once its last input is written. */
export class OpenAct {
  readonly id = newRecordId('act');
  private first: number | null = null;
  private last = -1;
  private closed = false;
  /** The inputs written for this act, in order. */
  readonly inputIds: InputId[] = [];

  constructor(
    private readonly recorder: InputRecorder,
    private readonly said: { instruction: string; thought?: string | null },
    private readonly assignmentId: AssignmentId | null,
  ) {}

  /** Write one device action. Returns the input's id, or null when it was sent as rejected. */
  input(d: InputDraft): InputId | null {
    if (this.closed) throw new Error('the act is closed: an input cannot join it any more');
    const written = this.recorder.write(this.id, d, this.assignmentId !== null);
    if (!written) return null;
    this.first ??= written.seq;
    this.last = written.seq;
    this.inputIds.push(written.id);
    return written.id;
  }

  /** Close the act: its record follows its last input. An act without an input leaves no record. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.first === null) return;
    this.recorder.closeAct({
      id: this.id,
      first_seq: this.first,
      last_seq: this.last,
      said: this.said,
      assignmentId: this.assignmentId,
    });
  }
}

/** Writes the records of one stream in order: inputs, the acts that span them, and a gap wherever the stream broke. */
export class InputRecorder {
  readonly stream: StreamId;
  private seq = 0;
  /** The frame the last input ended on. */
  private last: Shot | null = null;
  /** A device action is missing from the stream since the last input: the next input follows a gap record. */
  private broken: { reason: UnknownReason; detail: string } | null = null;
  /** A gap record was sent after the last input: a second one would say nothing new. */
  private gapSent = false;

  constructor(private readonly o: InputRecorderOptions) {
    this.stream = StreamId.parse(o.stream);
  }

  /** How many inputs the stream has. */
  get count(): number {
    return this.seq;
  }

  /** Open an act: the inputs written through it belong to it. `assignmentId`: the assignment the act carries out. */
  act(said: { instruction: string; thought?: string | null }, assignmentId: AssignmentId | null = null): OpenAct {
    return new OpenAct(this, said, assignmentId);
  }

  /**
   * The stream broke here and the next input starts on another frame: something changed the screen that is not an
   * input of this stream. For people, `detail` says what.
   */
  gap(reason: Exclude<UnknownReason, 'infra'>, detail: string): void {
    if (this.gapSent) return;
    this.o.send({ type: 'gap', gap: { stream: this.stream, after_seq: this.seq - 1, reason, detail: detail.slice(0, 500) } });
    this.gapSent = true;
    this.broken = null;
    this.last = null;
  }

  /** One device action as a record. Internal to the recorder and its acts. */
  write(actId: OpenAct['id'], d: InputDraft, forAssignment: boolean): { id: InputId; seq: number } | null {
    const kind = d.device === null ? null : inputKindOf(d.device);
    const mask = this.o.mask ?? ((t: string) => t);
    const raw = {
      device: d.device,
      act_id: actId,
      said: d.said ? mask(d.said) : null,
      point: d.point ?? null,
      at: Number.isFinite(d.at) ? new Date(d.at).toISOString() : null,
    };
    if (kind === null)
      return this.reject(
        raw,
        d.device === null ? 'the device did not say which action ran' : `the device action "${d.device}" has no input kind`,
      );
    if (!d.before || !d.after) return this.reject(raw, `no frame was taken ${d.before ? 'after' : 'before'} the device action`);
    const before = this.startsOn(d.before);
    const target: InputTarget = {
      ...(d.point ? { point: { x: d.point[0], y: d.point[1] } } : {}),
      ...(d.said ? { said: fit(mask(d.said)) } : {}),
      // An element id belongs to an assignment: without one the hands have no id to give.
      ...(d.elementId && forAssignment ? { element_id: d.elementId } : {}),
    };
    const candidate = {
      id: newRecordId('input'),
      stream: this.stream,
      seq: this.seq,
      act_id: actId,
      kind,
      target,
      ...this.valueOf(d, mask),
      frames: { before: before.ref.sha256, after: d.after.ref.sha256 },
      reaction: d.reaction,
      cause: d.cause,
      environment: this.o.environment(),
      acted_at: raw.at,
    };
    const parsed = Input.safeParse(candidate);
    if (!parsed.success) return this.reject(candidate, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    this.o.store(before);
    this.o.store(d.after);
    this.o.send({ type: 'input', input: parsed.data });
    this.seq++;
    this.last = d.after;
    this.gapSent = false;
    return { id: parsed.data.id, seq: parsed.data.seq };
  }

  /** The value an input carried, when it carried one. A text with a credential reference stands for a secret. */
  private valueOf(d: InputDraft, mask: (t: string) => string): { value?: InputValue } {
    const text = d.text == null ? null : fit(mask(d.text));
    if (text === null && !d.key && !d.delta && !d.url) return {};
    return {
      value: {
        ...(text !== null ? { text } : {}),
        ...(d.key ? { key: d.key } : {}),
        ...(d.delta ? { delta: d.delta } : {}),
        ...(d.url ? { url: d.url } : {}),
        masked: text !== null && hasCredRef(text),
      },
    };
  }

  /**
   * The frame an input starts on. The frame the last input ended on when the screen did not change since (one frame,
   * one hash); otherwise its own frame, after a gap record that says the stream broke.
   */
  private startsOn(before: Shot): Shot {
    const last = this.last;
    if (this.broken) this.gap(this.broken.reason === 'infra' ? 'gap_in_stream' : this.broken.reason, this.broken.detail);
    else if (last && last.ref.sha256 !== before.ref.sha256) {
      const changed = this.o.changed ?? ((a: Buffer, b: Buffer) => !a.equals(b));
      if (!changed(last.png, before.png)) return last;
      this.gap('not_watched', 'the screen changed between two inputs, with no input of the agent');
    }
    return before;
  }

  /** Send what could not be an input as it is, and remember that the stream misses a device action. */
  private reject(raw: object, reason: string): null {
    this.o.log?.(`input rejected: ${reason}`);
    this.o.send({ type: 'rejected', rejected: { stream: this.stream, kind: 'input', reason: fit(reason), raw } });
    this.broken = { reason: 'gap_in_stream', detail: 'a device action could not be recorded as an input' };
    this.gapSent = false;
    return null;
  }

  /** The record of an act, after its last input. Internal to the recorder and its acts. */
  closeAct(a: {
    id: OpenAct['id'];
    first_seq: number;
    last_seq: number;
    said: { instruction: string; thought?: string | null };
    assignmentId: AssignmentId | null;
  }): void {
    const mask = this.o.mask ?? ((t: string) => t);
    const candidate = {
      id: a.id,
      stream: this.stream,
      first_seq: a.first_seq,
      last_seq: a.last_seq,
      said: { instruction: fit(mask(a.said.instruction)), ...(a.said.thought ? { thought: fit(mask(a.said.thought)) } : {}) },
      ...(a.assignmentId ? { assignment_id: a.assignmentId } : {}),
    };
    const parsed = ActRecord.safeParse(candidate);
    if (parsed.success) this.o.send({ type: 'act', act: parsed.data });
    else {
      const reason = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      this.o.log?.(`act rejected: ${reason}`);
      this.o.send({ type: 'rejected', rejected: { stream: this.stream, kind: 'act', reason: fit(reason), raw: candidate } });
    }
  }
}

/** One device call the hands make themselves (a scroll, a hover probe, a reload, a setup wait), outside a planned act. */
export interface DirectCall {
  /** The device action's name ("Scroll", "Hover", "Reload", "Sleep", ...). */
  device: string;
  /** The device call itself. */
  perform: () => Promise<void>;
  /** A masked frame of the screen as it is now. */
  look: () => Promise<Shot>;
  /** The screen before the call, when the caller already has it; otherwise looked at first. */
  before?: Shot;
  now: () => number;
  /** Did the screen change between two frames (the hands' pixel rule)? */
  changed: (a: Buffer, b: Buffer) => boolean;
  cause: InputCause;
  target?: Pick<InputDraft, 'point' | 'said' | 'elementId'>;
  value?: Pick<InputDraft, 'text' | 'key' | 'delta' | 'url'>;
}

/**
 * Make one device call and write its input: the frames before and after it, and whether the screen changed between
 * them. The look comes after the call returned, so a change is at most that long ago; a call that fails leaves no
 * input and the error goes to the caller.
 */
export async function directInput(act: OpenAct, c: DirectCall): Promise<{ id: InputId | null; before: Shot; after: Shot }> {
  const before = c.before ?? (await c.look());
  const at = c.now();
  await c.perform();
  const after = await c.look();
  const ms = c.now() - at;
  const one = c.changed(before.png, after.png) ? reactedAfter(ms, true) : noneWithin(ms);
  const id = act.input({
    device: c.device,
    ...c.target,
    ...c.value,
    before,
    after,
    reaction: { first: one, settled: one },
    cause: c.cause,
    at,
  });
  return { id, before, after };
}
