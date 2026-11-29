// The session's step record: numbering, the latest finished step and screenshot, the last act with its outcome
// check, and the short history of acts and scrolls the suspect gate walks back through. The session host owns the
// browser and the vision calls; this only keeps what they produced, with types that say what is always there.
import type { ActVerification, ImageRef, Rect, ResponseTiming, UsageRecord } from '@roverqa/shared';
import type { RecordedStep } from '../repro/gate.js';
import { newId } from '../util/ids.js';

/** Acts and scrolls kept for the suspect gate's walk-back (see walkBackTrigger()). */
export const STEP_HISTORY = 20;

/** A screenshot in memory with its blob reference. */
export interface Shot {
  png: Buffer;
  ref: ImageRef;
}

/** A step in progress: its id and number are handed out when it starts, its usage is added as it runs. */
export interface StepDraft {
  id: string;
  seq: number;
  startedAt: Date;
  brainMs: number | null;
  usage: UsageRecord[];
  visionTokens: { input: number; output: number; calls: number };
  observationIds: string[];
}

/** The last act and its outcome check (read by the findings gate and the timing reports). */
export interface ActRecord {
  stepId: string;
  verification: ActVerification;
  /** The acted-on element, used to crop the symptom check. */
  targetRect: Rect | null;
  /** The screen right before the act, for the gate's before/after comparison. */
  before: Shot;
  /**
   * Second click or no reaction (see act()): the screen at the end of the grace period after the first try, where
   * its symptom shows. Kept in memory; stored as a blob only when a report uses it.
   */
  firstTry?: Shot;
  /** The screen after the whole act (after the second click, when there was one). */
  after: Shot;
  /** What was acted on and where (for timing findings). */
  instruction: string;
  screenName: string | null;
}

/** The latest finished step together with the screenshot it ended on. */
export interface StepAt {
  stepId: string;
  shot: Shot;
}

/** An act whose first try was ignored or never answered, with the frames and timing its report shows. */
export interface TimedAct {
  act: ActRecord;
  firstTry: Shot;
  response: ResponseTiming & { reaction: 'second_click' | 'none' };
}

export class StepRecorder {
  private seq = 0;
  private lastId: string | null = null;
  private shot: Shot | null = null;
  private act: ActRecord | null = null;
  private readonly recent: RecordedStep[] = [];

  /** Steps started so far (the number of the latest one). */
  get count(): number {
    return this.seq;
  }

  /** Starts the next step. `lastToolEnd` is when the previous tool call ended (the brain's think time runs from it). */
  begin(lastToolEnd: number | null, now = Date.now()): StepDraft {
    return {
      id: newId('step'),
      seq: ++this.seq,
      startedAt: new Date(now),
      brainMs: lastToolEnd === null ? null : Math.max(0, now - lastToolEnd),
      usage: [],
      visionTokens: { input: 0, output: 0, calls: 0 },
      observationIds: [],
    };
  }

  /** Adds one usage record to the step and its token totals. */
  addUsage(draft: StepDraft, record: UsageRecord, tokens: { input: number; output: number }, calls: number): void {
    draft.visionTokens.input += tokens.input;
    draft.visionTokens.output += tokens.output;
    draft.visionTokens.calls += calls;
    draft.usage.push(record);
  }

  /** The step was sent to control: it is now the latest one. */
  finished(stepId: string): void {
    this.lastId = stepId;
  }

  /** The screen as last captured (the one the next step starts from). */
  saw(shot: Shot): void {
    this.shot = shot;
  }

  get lastStepId(): string | null {
    return this.lastId;
  }

  get lastShot(): Shot | null {
    return this.shot;
  }

  /** The latest finished step and its screenshot; null before the first step. */
  latest(): StepAt | null {
    return this.lastId && this.shot ? { stepId: this.lastId, shot: this.shot } : null;
  }

  /** The latest finished step's id, for frames that must name one; only call once a step has finished. */
  requireLastStepId(): string {
    if (!this.lastId) throw new Error('no step has finished yet');
    return this.lastId;
  }

  get lastAct(): ActRecord | null {
    return this.act;
  }

  /**
   * The last act, when a report about `stepId` explains itself with three frames: the app ignored the first click
   * (second_click) or never reacted (none), and the frame after the first try was kept. Null for any other act, or
   * when the report is not about the last act.
   */
  timedAct(stepId: string): TimedAct | null {
    const act = this.act;
    if (!act || act.stepId !== stepId || !act.firstTry) return null;
    const response = act.verification.response;
    if (response?.reaction !== 'second_click' && response?.reaction !== 'none') return null;
    return { act, firstTry: act.firstTry, response: { ...response, reaction: response.reaction } };
  }

  /** An act finished: it is the last act, and its frames join the walk-back history. */
  recordAct(act: ActRecord, screenId: string | null): void {
    this.act = act;
    this.remember({
      stepId: act.stepId,
      verification: act.verification,
      instruction: act.instruction,
      before: act.before,
      after: act.after,
      screenId,
    });
  }

  /** A scroll finished: its frames join the walk-back history (it is not an act). */
  recordScroll(step: Omit<RecordedStep, 'verification'>): void {
    this.remember({ ...step, verification: null });
  }

  /** The latest acts and scrolls, oldest first, at most STEP_HISTORY. */
  get history(): RecordedStep[] {
    return this.recent;
  }

  private remember(s: RecordedStep): void {
    this.recent.push(s);
    if (this.recent.length > STEP_HISTORY) this.recent.shift();
  }
}
