// A replay of a plan of engine contract 2 (`JobAssignment.plan`, docs/reference/engine-contract.md): on a fresh app,
// one device action per step, each as one input on the attempt's stream, then the measurements the plan asks for.
// The stream ends with an attempt end: which inputs each step took, whether its target was located, where it stopped.
//
// - The agent decides nothing about what the replay showed. It has no outcome, no gate and no finding to send.
// - A target is found by what the plan called it (`target.said`), never at a point the plan carries, and never by
//   comparing screens: `expect_state` and `element_id` are the checker's to read.
// - A service that failed is unknown because of that service, on the step or the measurement it failed on.
import {
  type AttemptEnd,
  GRACE_CHECK_MS,
  type InfraError,
  type InputKind,
  type InputReaction,
  type JobAssignment,
  known,
  type Measurement,
  newRecordId,
  type ReplayAction,
  type Unknown,
  unknown,
  type VerifyPlanV2,
} from '@roverqa/shared';
import type { ResetFn } from '../app-reset.js';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import {
  type BrowserPort,
  InputRecorder,
  noneWithin,
  type OpenAct,
  type ReplayDriver,
  reactedAfter,
  type SharedHands,
  type Shot,
} from '../hands/index.js';
import type { ControlLink } from '../host/link.js';
import { carriesCredential, maskAgentText } from '../masking/credentials.js';
import { replayHands } from '../repro/step.js';
import { type RecordLink, RecordSender } from '../transport/records.js';
import { checkSymptom, measurement, readAnswer, unreadAnswer } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import { infraOf } from '../vision/infra.js';
import { LOGIN_QUESTION } from '../vision/login.js';
import { freshApp } from './fresh.js';
import type { StartCheck } from './start-check.js';

type Step = VerifyPlanV2['steps'][number];
type Wanted = VerifyPlanV2['measurements_wanted'][number];
type Hands = SharedHands<ReplayDriver>;
type StepEnd = AttemptEnd['steps'][number];
/** Why an attempt stopped at a step. */
type StopWhy = Pick<Unknown, 'reason'> & Partial<Pick<Unknown, 'detail' | 'infra'>>;

export interface PlanReplayDeps {
  assignment: JobAssignment & { plan: VerifyPlanV2 };
  link: ControlLink;
  vision: VisionCaller;
  makeHands: () => Promise<BrowserPort>;
  resetApp?: ResetFn | undefined;
  /** The plan replays on this container's own app, which it started itself (single use without a reset). */
  ownApp: boolean;
  /** The app instance the replay runs on, as control names it. */
  appInstance: string;
  /** The agent's check of the app at job start (start-check.ts); unset: none (unit tests of the replay alone). */
  startCheck?: StartCheck | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  isStopped?: (() => boolean) | undefined;
  log?: ((msg: string) => void) | undefined;
}

export interface PlanReplayResult {
  status: 'completed' | 'cancelled' | 'blocked';
  detail: string;
  infra?: InfraError;
}

/** The device action a step is made with, by the name the device gives it. Null: these hands cannot make the step. */
const DEVICE: Readonly<Record<InputKind, (s: Step) => string | null>> = {
  press: () => 'Tap',
  hover: () => 'Hover',
  type: (s) => (s.value?.text === undefined ? null : 'Input'),
  key: (s) => (s.value?.key ? 'KeyboardPress' : null),
  scroll: (s) => (s.value?.delta ? 'Scroll' : null),
  drag: (s) => (s.value?.delta ? 'DragAndDrop' : null),
  wait: () => 'Sleep',
  reload: () => 'Reload',
  // Back is the one navigation the hands can make themselves; opening an address is not a device action they have.
  navigate: (s) => (s.value?.url ? null : 'GoBack'),
};

/** Steps that act on a place of the screen: their target is located first. */
const POINTED = new Set<InputKind>(['press', 'hover', 'drag']);

/** A scroll of the plan as the hands scroll: the direction of its longer side, and how far. */
function scrollOf(delta: { x: number; y: number }): NonNullable<ReplayAction['scroll']> {
  const vertical = Math.abs(delta.y) >= Math.abs(delta.x);
  const by = vertical ? delta.y : delta.x;
  return { direction: vertical ? (by < 0 ? 'up' : 'down') : by < 0 ? 'left' : 'right', distance_px: Math.abs(by) };
}

/** Did the screen change between two frames (the hands' pixel rule)? */
const changed = (a: Buffer, b: Buffer) => classifyChange(pixelDiff(a, b)) !== 'none';

/** What one step left behind. `stop`: the attempt ends at this step. */
interface StepRun {
  end: StepEnd;
  stop: StopWhy | null;
  /** The frames around the step's input and how the screen reacted; null when no input was made. */
  made: { before: Shot; after: Shot; first: InputReaction } | null;
  measurements: Measurement[];
}

const stopFor = (why: Unknown): StopWhy => ({
  reason: why.reason,
  ...(why.detail === undefined ? {} : { detail: why.detail }),
  ...(why.infra ? { infra: why.infra } : {}),
});

/** One attempt of one plan on one fresh browser. */
export class PlanReplay {
  private readonly plan: VerifyPlanV2;
  private readonly recorder: InputRecorder;
  private readonly sender: RecordSender;
  private readonly attemptId = newRecordId('attempt');
  /** The first service failure of the attempt: the job is blocked by it. */
  private infra: InfraError | null = null;

  constructor(private readonly d: PlanReplayDeps) {
    const a = d.assignment;
    this.plan = a.plan;
    const queue: RecordLink = {
      sendDurable: (type, payload) => {
        d.link.sendDurable(type, payload);
        return 0;
      },
    };
    this.sender = new RecordSender(queue, a.job.id, d.log);
    this.recorder = new InputRecorder({
      stream: newRecordId('stream'),
      environment: () => ({ viewport: this.viewport, app_instance: d.appInstance }),
      send: (r) => void this.sender.record(r),
      store: (s) => d.link.putBlob(s.ref.sha256, s.png, s.ref.mime),
      changed,
      mask: this.mask,
      ...(d.log ? { log: d.log } : {}),
    });
  }

  private viewport = { w: 0, h: 0 };

  private readonly mask = (text: string): string => maskAgentText(text, this.d.assignment.credentials);

  private get graceMs(): number {
    return this.d.assignment.timeouts.grace_ms ?? 0;
  }

  private log(m: string): void {
    this.d.log?.(`plan ${this.plan.plan_id}: ${m}`);
  }

  private stopped(): boolean {
    return this.d.isStopped?.() ?? false;
  }

  private fail(e: unknown): Unknown {
    this.infra ??= infraOf(e);
    return unreadAnswer(e);
  }

  /** Replay the plan once and send the attempt's records; the job's status says only how the job itself went. */
  async run(): Promise<PlanReplayResult> {
    const a = this.d.assignment;
    const { link } = this.d;
    link.sendDurable('job.accepted', { job_id: a.job.id });
    link.sendDurable('job.status', { job_id: a.job.id, status: 'running', detail: null });
    const end = await this.attempt();
    this.sender.record({ type: 'attempt_end', attempt_end: end });
    const where = end.ended.type === 'completed' ? 'every step was made' : `stopped at step ${end.ended.step} (${end.ended.reason})`;
    const detail = `the plan was replayed once: ${where}`;
    this.log(detail);
    const infra = this.infra;
    const status = infra ? 'blocked' : this.stopped() ? 'cancelled' : 'completed';
    link.sendDurable('job.status', { job_id: a.job.id, status, detail, ...(infra ? { infra_error: infra } : {}) });
    return { status, detail, ...(infra ? { infra } : {}) };
  }

  private ended(steps: StepEnd[], ended: AttemptEnd['ended'], measurements: Measurement[]): AttemptEnd {
    return { attempt_id: this.attemptId, plan_id: this.plan.plan_id, stream: this.recorder.stream, steps, ended, measurements };
  }

  /** An attempt that made no step: it stopped at the first one. A plan without steps has nothing to stop at. */
  private notStarted(why: Unknown): AttemptEnd {
    if (!this.plan.steps.length) return this.ended([], { type: 'completed' }, []);
    return this.ended([{ step: 0, input_ids: [], located: why }], { type: 'stopped_at', step: 0, ...stopFor(why) }, []);
  }

  private async attempt(): Promise<AttemptEnd> {
    const a = this.d.assignment;
    const app = a.app ?? { instance_id: null, url: null, reset: { url: null, command: null } };
    // Nothing answers at the app: the attempt does not start, and the job ends blocked with a typed app error.
    try {
      await this.d.startCheck?.reach();
    } catch (e) {
      return this.notStarted(this.fail(e));
    }
    const fresh = await freshApp({ reset: app.reset, ...(this.d.resetApp ? { resetApp: this.d.resetApp } : {}), ownApp: this.d.ownApp });
    if (!fresh.ok) return this.notStarted(unknown('app_unhealthy', fresh.why));
    let h: Hands;
    try {
      h = await replayHands({
        assignment: a,
        link: this.d.link,
        makeHands: this.d.makeHands,
        graceMs: this.graceMs,
        settleMs: a.timeouts.settle_ms,
        now: this.d.now ?? Date.now,
        sleep: this.d.sleep,
        isStopped: this.d.isStopped,
      });
    } catch (e) {
      return this.notStarted(this.fail(e));
    }
    try {
      this.viewport = { w: h.viewport.width, h: h.viewport.height };
      // The app shows a blank frame: no step is made on it, and the job ends blocked with a typed app error.
      try {
        await this.d.startCheck?.probe(async () => (await h.peek()).png, 'at the start');
      } catch (e) {
        return this.notStarted(this.fail(e));
      }
      return await this.steps(h);
    } finally {
      await h.close(undefined, this.d.log);
    }
  }

  private async steps(h: Hands): Promise<AttemptEnd> {
    const steps: StepEnd[] = [];
    const measurements: Measurement[] = [];
    let before: Shot | null = null;
    for (const [i, step] of this.plan.steps.entries()) {
      let run: StepRun;
      if (this.stopped()) {
        const why = unknown('not_applicable', 'the job was stopped before this step was made');
        run = { end: { step: i, input_ids: [], located: why }, stop: stopFor(why), made: null, measurements: [] };
      } else run = await this.step(h, i, step, before);
      steps.push(run.end);
      measurements.push(...run.measurements);
      if (run.made) {
        before = run.made.after;
        const wanted = this.plan.measurements_wanted.filter((w) => w.at_step === i);
        for (const w of wanted) measurements.push(await this.measure(w, run.made));
      }
      if (run.stop) return this.ended(steps, { type: 'stopped_at', step: i, ...run.stop }, measurements);
    }
    return this.ended(steps, { type: 'completed' }, measurements);
  }

  /** One step: locate its target, make its one device action, watch the screen, write the input. */
  private async step(h: Hands, i: number, step: Step, last: Shot | null): Promise<StepRun> {
    const none = (located: StepEnd['located'], why: Unknown, measurements: Measurement[] = []): StepRun => ({
      end: { step: i, input_ids: [], located },
      stop: stopFor(why),
      made: null,
      measurements,
    });
    const device = DEVICE[step.kind](step);
    const nothing = unknown('not_applicable', 'the step names no target to locate');
    if (device === null) return none(nothing, unknown('not_applicable', `these hands cannot make this ${step.kind} step`));
    const said = step.target.said ?? null;
    if (said === null && POINTED.has(step.kind)) return none(nothing, nothing);
    let located: StepEnd['located'] = nothing;
    let at: [number, number] | null = null;
    let measurements: Measurement[] = [];
    try {
      const before = last ?? (await h.peek());
      if (said !== null) {
        const found = await h.locate(said);
        located = known(found !== null, 1, 'locate');
        if (!found) return none(located, unknown('diverged', `the target of the step was not found on the screen: ${this.mask(said)}`));
        at = found.center;
      }
      if (carriesCredential(step.value?.text)) {
        const asked = await this.signIn(before);
        measurements = [asked.measurement];
        if (!asked.ok) return none(located, asked.why, measurements);
      }
      const act = this.recorder.act({ instruction: `step ${i} of plan ${this.plan.plan_id}` });
      try {
        const made = await this.input(h, act, { i, step, device, at, before });
        return { end: { step: i, input_ids: [...act.inputIds], located }, stop: null, made, measurements };
      } finally {
        act.close();
      }
    } catch (e) {
      const why = this.fail(e);
      // What was located before the failure stays known; a locate that failed is unknown for the failure's reason.
      return none(located.known ? located : why, why, measurements);
    }
  }

  /** A credential is typed only into the sign-in form (one vision question, as in a session); the answer is a measurement. */
  private async signIn(
    before: Shot,
  ): Promise<{ ok: true; measurement: Measurement } | { ok: false; why: Unknown; measurement: Measurement }> {
    let answer: Measurement['answer'];
    try {
      answer = readAnswer(await checkSymptom(this.d.vision, before.png, LOGIN_QUESTION));
    } catch (e) {
      answer = this.fail(e);
    }
    this.d.link.putBlob(before.ref.sha256, before.png, before.ref.mime);
    const m = measurement('vision_question', LOGIN_QUESTION, [before.ref], answer, this.mask);
    if (!answer.known) return { ok: false, why: answer, measurement: m };
    if (answer.value === 'yes') return { ok: true, measurement: m };
    return { ok: false, why: unknown('diverged', 'the step types a credential and the screen is not the sign-in form'), measurement: m };
  }

  /** Make the step's device action and write its input: the frames around it and how the screen reacted. */
  private async input(
    h: Hands,
    act: OpenAct,
    s: { i: number; step: Step; device: string; at: [number, number] | null; before: Shot },
  ): Promise<NonNullable<StepRun['made']>> {
    const { step, device, at, before } = s;
    const delta = step.value?.delta ?? null;
    const to: [number, number] | null = device === 'DragAndDrop' && at && delta ? [at[0] + delta.x, at[1] + delta.y] : null;
    const zero = h.now();
    if (device === 'Reload' || device === 'GoBack') {
      const r = await h.port.browserAction?.(device === 'Reload' ? 'reload' : 'back');
      if (!r?.ok) throw new Error(r?.detail ?? 'browser actions are not available');
    } else
      await h.port.perform({
        action_type: device,
        center: at,
        text: step.value?.text ?? null,
        key: step.value?.key ?? null,
        scroll: device === 'Scroll' && delta ? scrollOf(delta) : null,
        locate_prompt: step.target.said ?? null,
        to,
      });
    const settleMs = this.d.assignment.timeouts.settle_ms;
    if (settleMs > 0) await h.sleep(settleMs);
    // The time from before the device call to the first changed frame holds the agent's own work: it is at most that.
    const w = await h.watch({
      before: before.png,
      zero,
      windowStart: zero,
      graceMs: this.graceMs,
      checkMs: GRACE_CHECK_MS,
      lookFirst: true,
    });
    let after: Shot = w.changed ?? w.quiet ?? before;
    let first = noneWithin(Math.max(this.graceMs, h.now() - zero));
    let settled = first;
    if (w.changed) {
      first = reactedAfter(w.responseMs ?? h.now() - zero, true);
      const rest = await h.settle({ zero, after: w.changed, afterAt: h.now(), reacted: true, deadline: zero + this.graceMs });
      after = rest.frame;
      settled = rest.result === 'settled' ? reactedAfter(rest.settledMs, true) : noneWithin(rest.settledMs);
    }
    act.input({
      device,
      point: at,
      said: step.target.said ?? null,
      text: step.value?.text ?? null,
      key: step.value?.key ?? null,
      delta,
      before,
      after,
      reaction: { first, settled },
      cause: { type: 'route', edge: `plan:${this.plan.plan_id}:${s.i}` },
      at: zero,
    });
    return { before, after, first };
  }

  /** One measurement the plan asks for at a step, taken on the frames of that step's input. */
  private async measure(w: Wanted, made: NonNullable<StepRun['made']>): Promise<Measurement> {
    const { before, after, first } = made;
    if (w.instrument === 'pixel_probe') {
      const moved = known<'yes' | 'no'>(changed(before.png, after.png) ? 'yes' : 'no', 1, 'pixel_probe');
      return measurement('pixel_probe', w.question, [before.ref, after.ref], moved, this.mask);
    }
    if (w.instrument === 'timing') {
      // The time is the one on the step's input, where it also says that it is an upper bound.
      const time =
        first.type === 'measured' || first.type === 'at_most'
          ? known({ value: first.ms }, 1, 'timing')
          : unknown('not_applicable', 'the screen did not react to the step while it was watched');
      return measurement('timing', w.question, [before.ref, after.ref], time, this.mask);
    }
    let answer: Measurement['answer'];
    try {
      answer = readAnswer(await checkSymptom(this.d.vision, after.png, w.question));
    } catch (e) {
      // The measurement is unknown for the failure's reason; the replay itself goes on.
      answer = unreadAnswer(e);
    }
    return measurement('vision_question', w.question, [after.ref], answer, this.mask);
  }
}
