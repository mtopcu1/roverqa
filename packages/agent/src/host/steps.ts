// The session's step record and the one place a step's bookkeeping lives: numbering, the counters and usage records
// a step carries, the assembled and masked `Step` frame, the latest finished step and screenshot, the last act with
// its outcome check, and the short history of acts and scrolls the suspect gate walks back through. The session host
// owns the browser and the vision calls; the act pipeline, the observer and the suspect flow record through this.
import { type ActVerification, type ImageRef, type Rect, type ResponseTiming, Step, type SubStep, type UsageRecord } from '@roverqa/shared';
import { maskAgentText, maskNullable, type NamedValue } from '../masking/credentials.js';
import type { RecordedStep } from '../repro/gate.js';
import { newId } from '../util/ids.js';
import { type UsageScope, usageRecord } from '../util/usage.js';

/** Whose steps these are, the vision model their usage is billed to, and the values their texts are masked for. */
export interface StepScope extends UsageScope {
  runId: string | null;
  sessionId: string;
  visionModel: string;
  visionEndpointId: string | null;
  credentials: readonly NamedValue[];
}

/** What a finished step says, besides its draft: assembled into the `Step` frame by finish(). */
export interface StepFrame {
  tool: Step['tool'];
  instruction: string | null;
  brainThought: string | null;
  timings: { actMs: number | null; screenshotMs: number; describeMs: number | null; identifyMs: number | null };
  substeps: SubStep[];
  before: ImageRef | null;
  after: ImageRef;
  atCapture: Step['screen_at_capture'];
  result: Step['result'];
}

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
  /** Agent counters not yet attached to a step (see count()). */
  private readonly counters = new Map<string, number>();
  private lastId: string | null = null;
  private shot: Shot | null = null;
  private act: ActRecord | null = null;
  private readonly recent: RecordedStep[] = [];

  constructor(private readonly scope: StepScope) {}

  /** Steps started so far (the number of the latest one). */
  get started(): number {
    return this.seq;
  }

  /**
   * Count something for the run metrics (`RunMetrics.agent_counters`). Counters ride on the next step that finishes
   * (`Step.result.counters`), so work between steps (a gate check, a brain restart) is attributed too.
   */
  count(name: string, n = 1): void {
    if (!(n > 0)) return;
    this.counters.set(name, (this.counters.get(name) ?? 0) + Math.round(n));
  }

  /** Counters waiting for the next step (for tests and the session log). */
  get pendingCounters(): Record<string, number> {
    return Object.fromEntries(this.counters);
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

  /** One vision call (or `calls` of them) made for the step: its usage record and the step's token totals. */
  usage(draft: StepDraft, purpose: UsageRecord['purpose'], tokens: { input: number; output: number }, ms: number, calls = 1): void {
    draft.visionTokens.input += tokens.input;
    draft.visionTokens.output += tokens.output;
    draft.visionTokens.calls += calls;
    draft.usage.push(this.usageRecord(draft.id, purpose, tokens, ms, calls));
  }

  /** A vision usage record of this session; `stepId` null for a call that belongs to no step. */
  usageRecord(
    stepId: string | null,
    purpose: UsageRecord['purpose'],
    tokens: { input: number; output: number },
    ms: number,
    calls = 1,
  ): UsageRecord {
    const s = this.scope;
    return usageRecord(s, {
      source: 'vision',
      purpose,
      model: s.visionModel,
      input: tokens.input,
      output: tokens.output,
      images: calls,
      ms,
      stepId,
      visionEndpointId: s.visionEndpointId,
    });
  }

  /**
   * The step's frame for control: the draft and `f` assembled, its texts masked, the waiting counters attached. The
   * step is then the latest one. Sending it (and the draft's usage records) is the caller's.
   */
  finish(draft: StepDraft, f: StepFrame, ended = new Date()): Step {
    const s = this.scope;
    const counters = this.drainCounters();
    const step = Step.parse({
      id: draft.id,
      project_id: s.projectId,
      run_id: s.runId,
      job_id: s.jobId,
      session_id: s.sessionId,
      seq: draft.seq,
      tool: f.tool,
      instruction: maskNullable(f.instruction, s.credentials, maskAgentText),
      brain_thought: maskNullable(f.brainThought, s.credentials, maskAgentText),
      started_at: draft.startedAt.toISOString(),
      ended_at: ended.toISOString(),
      timings: {
        brain_ms: draft.brainMs,
        wait_before_ms: 0,
        act_ms: f.timings.actMs,
        screenshot_ms: Math.max(0, f.timings.screenshotMs),
        describe_ms: f.timings.describeMs,
        identify_ms: f.timings.identifyMs,
        total_ms: Math.max(0, ended.getTime() - draft.startedAt.getTime()),
      },
      substeps: f.substeps,
      screenshot_before: f.before,
      screenshot_after: f.after,
      observation_ids: draft.observationIds,
      screen_at_capture: f.atCapture,
      result: { ...this.maskResult(f.result), ...(counters ? { counters } : {}) },
      vision_tokens: { ...draft.visionTokens, cache_read: 0, cache_write: 0 },
    });
    this.lastId = step.id;
    return step;
  }

  /** What the app or the vision model said about a step's result, masked. */
  private maskResult(r: Step['result']): Step['result'] {
    const creds = this.scope.credentials;
    return {
      ...r,
      summary: maskNullable(r.summary, creds),
      error: maskNullable(r.error, creds),
      ...(r.verification ? { verification: { ...r.verification, note: maskNullable(r.verification.note, creds) } } : {}),
    };
  }

  private drainCounters(): Record<string, number> | null {
    if (this.counters.size === 0) return null;
    const out = Object.fromEntries([...this.counters.entries()].sort(([a], [b]) => a.localeCompare(b)));
    this.counters.clear();
    return out;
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
