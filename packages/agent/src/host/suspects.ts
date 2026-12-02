// The session's one way to send a `finding.suspect`: ids, time and masking are filled in here, so the three kinds of
// report (a gated report from the brain, a report the gate couldn't check, a slow response Rover measured itself)
// only say what they found. Credential values in any text the report carries (the brain's words, the gate's vision
// answers) are replaced by their `{{cred:name}}` references before the frame leaves the agent (spec §10).
//
// Every report also travels as a `Report` record on the session's stream (docs/reference/engine-contract.md): what
// the agent said, and the answers to its own checks as measurements. The agent decides nothing there: the record is
// sent whatever the checks answered, and a check that was unclear or could not run is a measurement with an unknown answer.
import {
  type ActVerification,
  errorMessage,
  type FindingKind,
  type FindingTiming,
  type ImageRef,
  type InputId,
  known,
  type McpToolInput,
  type McpToolOutput,
  type Measurement,
  newRecordId,
  RECORD_TEXT_MAX,
  Report,
  type ResponseTiming,
  type StreamId,
  type StreamRecord,
  type SuspectReport,
  type VisionCostPolicy,
} from '@roverqa/shared';
import { maskAgentText, maskAppText, maskNullable, type NamedValue } from '../masking/credentials.js';
import { runSuspectGate } from '../repro/gate.js';
import { newId, nowIso } from '../util/ids.js';
import { measurement, readAnswer, unreadAnswer } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import type { ControlLink } from './link.js';
import type { Shot, StepAt, StepRecorder } from './steps.js';

/** What a report says; the reporter adds the ids, the time, and masks every text field. */
export type SuspectDraft = Omit<SuspectReport, 'finding_id' | 'project_id' | 'job_id' | 'session_id' | 'reported_at'> & {
  /** Set when the caller already handed the id out (the brain's reply names it). */
  finding_id?: string;
};

export interface SuspectReporterContext {
  projectId: string;
  jobId: string;
  sessionId: string;
  credentials: readonly NamedValue[];
}

export class SuspectReporter {
  constructor(
    private readonly ctx: SuspectReporterContext,
    private readonly link: Pick<ControlLink, 'sendDurable'>,
  ) {}

  /** Mask credential values at any length (what the brain wrote may quote one). */
  mask(text: string): string {
    return maskAgentText(text, this.ctx.credentials);
  }

  /** Send one suspect; returns its finding id. */
  send(d: SuspectDraft): string {
    const { finding_id, gate, ...rest } = d;
    const id = finding_id ?? newId('finding');
    const suspect: SuspectReport = {
      ...rest,
      finding_id: id,
      project_id: this.ctx.projectId,
      job_id: this.ctx.jobId,
      session_id: this.ctx.sessionId,
      title: this.mask(d.title),
      expected: this.mask(d.expected),
      actual: this.mask(d.actual),
      reported_steps: this.mask(d.reported_steps),
      symptom_check: this.mask(d.symptom_check),
      reported_at: nowIso(),
      ...(gate !== undefined ? { gate: gate ? this.maskGate(gate) : gate } : {}),
    };
    this.link.sendDurable('finding.suspect', { suspect });
    return id;
  }

  /** The gate's vision answers can quote the screen: mask credential values in them. */
  private maskGate(gate: NonNullable<SuspectReport['gate']>): NonNullable<SuspectReport['gate']> {
    const creds = this.ctx.credentials;
    return {
      ...gate,
      symptom: gate.symptom ? { ...gate.symptom, explanation: maskAppText(gate.symptom.explanation, creds) } : gate.symptom,
      act: gate.act
        ? { ...gate.act, verification: { ...gate.act.verification, note: maskNullable(gate.act.verification.note, creds) } }
        : gate.act,
    };
  }
}

/** The session's stream of records, as a report needs it. */
export interface ReportStream {
  readonly stream: StreamId;
  /** The last input written to the stream; null when it has none yet. */
  lastInputId(): InputId | null;
  send(record: StreamRecord): void;
}

type GateResult = Awaited<ReturnType<typeof runSuspectGate>>;
type ReportInput = McpToolInput<'report_suspect'>;
type ReportOutput = McpToolOutput<'report_suspect'>;

/** What the suspect flow needs from the session host. */
export interface SuspectFlowDeps {
  vision: VisionCaller;
  cost: Pick<VisionCostPolicy, 'symptom_decision_on_full' | 'ask_clipping_contrast'>;
  steps: StepRecorder;
  reporter: SuspectReporter;
  link: Pick<ControlLink, 'putBlob'>;
  store(shot: Shot): void;
  /** Take a fresh look (a report before anything was seen). */
  look(): Promise<unknown>;
  /** The described screen, and the screen the gate's walk-back keys on (a route-confirmed one counts too). */
  screenId(): string | null;
  gateScreenId(): string | null;
  /** Mask credential values in text the brain is told. */
  maskText(text: string): string;
  /** Control's duplicate hint for a sent finding (none when control can't answer). */
  dedupeHint(findingId: string): Promise<ReportOutput['possible_duplicate']>;
  /** Where the reports go as records. Absent: the session writes no stream. */
  reports?: ReportStream;
}

/** A first visible change slower than the threshold, measured on one act. */
export interface SlowResponse {
  stepId: string;
  verification: ActVerification;
  instruction: string;
  screen: { key: string; id: string | null; name: string | null };
  response: ResponseTiming;
  before: Shot;
  /** Last frame of the grace period with no change yet. */
  quiet: Shot | null;
  changed: Shot;
}

/**
 * The session's suspects: the brain's reports through the suspect gate (SPEC §22), reports the gate couldn't check,
 * and slow responses Rover measures itself. Keeps the titles for the context-reset brief.
 */
export class SuspectFlow {
  /** Suspect titles so far (masked), for the session journal. */
  readonly titles: string[] = [];
  /** Slow-response findings raised in this session (screen + instruction), so a slow element is reported once. */
  private readonly slowRaised = new Set<string>();

  constructor(private readonly d: SuspectFlowDeps) {}

  /**
   * A first visible change later than `slow_response_ms` (docs/findings.md#slow-response): Rover raises the
   * suspect itself, confirmed by measurement (no vision check), once per element and screen in a session. The repro
   * measures it again on a fresh app before anything is filed.
   */
  raiseSlowResponse(s: SlowResponse): void {
    const key = `${s.screen.key}|${s.instruction.trim().toLowerCase()}`;
    if (this.slowRaised.has(key)) return;
    this.slowRaised.add(key);
    this.d.steps.count('slow_response_suspects');
    const { stepId, response, before, quiet, changed } = s;
    const what = this.d.reporter.mask(s.instruction);
    const ms = response.response_ms ?? 0;
    const screen = s.screen.name;
    const secs = (n: number) => `${(n / 1000).toFixed(1)} s`;
    const question = `Did the screen take longer than ${response.slow_response_ms} ms to react to "${what}"?`;
    const image = quiet ?? before;
    for (const shot of [before, image, changed]) this.d.store(shot);
    const timing: FindingTiming = { element: what, screen_name: screen, discovery: response };
    this.titles.push(`Slow response: ${what}`.slice(0, 120));
    this.record(
      {
        what: `The first visible change came ${ms} ms after "${what}".`,
        expected: `The screen reacts within ${response.slow_response_ms} ms.`,
      },
      [
        measurement(
          'timing',
          'How many ms after the input did the agent first see the screen changed?',
          [before.ref, changed.ref],
          known({ value: ms }, 1, 'timing'),
        ),
      ],
    );
    this.d.reporter.send({
      step_id: stepId,
      screen_id: s.screen.id,
      kind: 'slow_response',
      title: `Slow response: "${what.slice(0, 60)}" took ${secs(ms)}${screen ? ` on ${screen}` : ''}`,
      severity: 'S4',
      timing,
      expected: `The screen reacts within ${secs(response.slow_response_ms)} of "${what}".`,
      actual: `The first visible change came ${ms} ms after the action (checked every ${response.check_ms} ms).`,
      reported_steps: what,
      symptom_check: question,
      evidence: [
        { kind: 'screenshot', image: before.ref, step_id: stepId, caption: 'Before the click' },
        ...(quiet ? [{ kind: 'screenshot' as const, image: quiet.ref, step_id: stepId, caption: 'After the click: no change yet' }] : []),
        { kind: 'screenshot', image: changed.ref, step_id: stepId, caption: `First change after ${ms} ms` },
        { kind: 'step', step_id: stepId, caption: 'Step that led here' },
      ],
      gate: {
        act: { step_id: stepId, verification: s.verification },
        // Confirmed by measurement, not by vision: the answer comes from the pixel checks.
        symptom: {
          question,
          answer: 'yes',
          explanation: `Measured: the first visible change came ${ms} ms after the action (threshold ${response.slow_response_ms} ms, checked every ${response.check_ms} ms). No vision check: slow responses are confirmed by measuring again.`,
          image: image.ref,
        },
      },
    });
  }

  /** The brain's report: gate it, send it with its evidence, and tell the brain what happened. */
  async report(a: ReportInput): Promise<ReportOutput> {
    const at = await this.reportedAt();
    const findingId = newId('finding');
    this.titles.push(this.d.reporter.mask(a.title).slice(0, 120));
    let g: GateResult;
    try {
      g = await this.gate(a, at);
    } catch (e) {
      // The check could not run: its one question still travels, with the reason it has no answer.
      this.d.store(at.shot);
      this.record({ what: a.actual, expected: a.expected }, [this.asked(a.symptom_check, [at.shot.ref], unreadAnswer(e))]);
      return this.reportUngated(a, findingId, at, errorMessage(e));
    }
    this.record({ what: a.actual, expected: a.expected }, this.measurements(g));
    // The walk-back moved the trigger to an earlier act: the finding's path ends there, not at the late report.
    const moved = g.triggerStepId && g.triggerStepId !== at.stepId ? g.triggerStepId : null;
    this.noteGate(g, at.shot);
    const { kind, evidence, timing } = this.evidenceFor(at, g, moved);
    this.d.reporter.send({
      finding_id: findingId,
      step_id: moved ?? at.stepId,
      screen_id: this.d.screenId(),
      ...(kind !== 'bug' ? { kind } : {}),
      title: a.title,
      severity: a.severity,
      ...(timing ? { timing } : {}),
      expected: a.expected,
      actual: a.actual,
      reported_steps: a.steps,
      symptom_check: a.symptom_check,
      symptom_kind: a.symptom_kind ?? 'static',
      evidence,
      gate: g.gate,
    });
    const possibleDuplicate = await this.d.dedupeHint(findingId);
    return this.reply(findingId, g, possibleDuplicate);
  }

  /** The gate's vision calls as measurements: each question, the frames it was asked of, and its answer. */
  private measurements(g: GateResult): Measurement[] {
    return g.symptom.calls.flatMap((c) => {
      if (!c.asked) return [];
      for (const f of c.asked.frames) this.d.store(f);
      return [
        this.asked(
          c.asked.question,
          c.asked.frames.map((f) => f.ref),
          readAnswer(c),
        ),
      ];
    });
  }

  /** One vision question as a measurement, with credential values masked in its texts. */
  private asked(question: string, frames: readonly ImageRef[], answer: Measurement['answer']): Measurement {
    return measurement('vision_question', question, frames, answer, (t) => this.d.reporter.mask(t));
  }

  /**
   * What the agent said it saw, as a record on the session's stream, at the stream's last input. Sent whatever the
   * measurements say. A report that is not a valid record (no input to name yet) is sent on as it is, rejected.
   */
  private record(said: { what: string; expected: string }, measurements: Measurement[]): void {
    const s = this.d.reports;
    if (!s) return;
    const fit = (t: string) => this.d.reporter.mask(t).slice(0, RECORD_TEXT_MAX);
    const candidate = {
      id: newRecordId('report'),
      stream: s.stream,
      at_input: s.lastInputId(),
      said: { what: fit(said.what), expected: fit(said.expected) },
      measurements,
    };
    const parsed = Report.safeParse(candidate);
    if (parsed.success) {
      s.send({ type: 'report', report: parsed.data });
      return;
    }
    const reason = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    s.send({ type: 'rejected', rejected: { stream: s.stream, kind: 'report', reason: reason.slice(0, RECORD_TEXT_MAX), raw: candidate } });
  }

  /** Suspect gate (SPEC §22): symptom vision check (full screenshot by default) + the last act's verification. */
  private gate(a: ReportInput, at: StepAt): Promise<GateResult> {
    return runSuspectGate({
      vision: this.d.vision,
      png: at.shot.png,
      shot: at.shot.ref,
      question: this.d.reporter.mask(a.symptom_check),
      lastAct: this.lastActForGate(),
      decisionOnFull: this.d.cost.symptom_decision_on_full,
      visualChecks: this.d.cost.ask_clipping_contrast,
      kind: a.symptom_kind ?? 'static',
      history: this.d.steps.history,
      screenId: this.d.gateScreenId(),
    });
  }

  /** Count the gate's vision calls and store the images it cropped or picked. */
  private noteGate(g: GateResult, shot: Shot): void {
    this.d.steps.count('check_calls', g.symptom.calls.length);
    this.d.steps.count(
      'check_input_tokens',
      g.symptom.calls.reduce((n, c) => n + c.usage.input, 0),
    );
    this.d.steps.count('check_crops', g.symptom.crops);
    this.d.steps.count('check_crop_fallbacks', g.symptom.cropFallbacks);
    for (const c of g.symptom.calls) {
      if (c.visual?.clipping) this.d.steps.count('check_clipping');
      if (c.visual?.low_contrast) this.d.steps.count('check_low_contrast');
    }
    if (g.symptom.check.image.sha256 !== shot.ref.sha256)
      this.d.link.putBlob(g.symptom.check.image.sha256, g.symptom.png, g.symptom.check.image.mime);
    const beforeRef = g.symptom.check.before_image;
    if (beforeRef && g.symptom.beforePng) this.d.link.putBlob(beforeRef.sha256, g.symptom.beforePng, beforeRef.mime);
  }

  /**
   * The report's kind, evidence and timing. A report right after an ignored first click or an element that didn't
   * react: its evidence explains itself with three frames, and a "no reaction" is its own kind
   * (docs/findings.md#no-reaction).
   */
  private evidenceFor(
    at: StepAt,
    g: GateResult,
    moved: string | null,
  ): { kind: FindingKind; evidence: SuspectReport['evidence']; timing: FindingTiming | null } {
    const { shot, stepId: lastStepId } = at;
    const timed = moved ? null : this.d.steps.timedAct(lastStepId);
    if (!timed) {
      const evidence: SuspectReport['evidence'] = moved
        ? [
            { kind: 'screenshot', image: g.symptom.check.image, step_id: moved, caption: 'Screen right after the step that caused it' },
            { kind: 'screenshot', image: shot.ref, step_id: lastStepId, caption: 'Screen when the suspect was reported' },
            { kind: 'step', step_id: moved, caption: 'Step that led here' },
          ]
        : [
            { kind: 'screenshot', image: shot.ref, step_id: lastStepId, caption: 'Screen when the suspect was reported' },
            { kind: 'step', step_id: lastStepId, caption: 'Step that led here' },
          ];
      return { kind: 'bug', evidence, timing: null };
    }
    const r = timed.response;
    const waited = r.grace_ms > 0 ? `After the click, waited ${r.grace_ms} ms: no change` : 'After the click: no change';
    for (const x of [timed.act.before, timed.firstTry, timed.act.after]) this.d.store(x);
    const evidence: SuspectReport['evidence'] = [
      { kind: 'screenshot', image: timed.act.before.ref, step_id: lastStepId, caption: 'Before the click' },
      { kind: 'screenshot', image: timed.firstTry.ref, step_id: lastStepId, caption: waited },
      {
        kind: 'screenshot',
        image: timed.act.after.ref,
        step_id: lastStepId,
        caption: r.reaction === 'none' ? 'After the second click: still no change' : 'After the second click',
      },
      { kind: 'step', step_id: lastStepId, caption: 'Step that led here (its screenshot is after the second click)' },
    ];
    const timing: FindingTiming = { element: this.d.reporter.mask(timed.act.instruction), screen_name: timed.act.screenName, discovery: r };
    return { kind: r.reaction === 'none' ? 'no_reaction' : 'bug', evidence, timing };
  }

  /** What the brain is told about its report. */
  private reply(findingId: string, g: GateResult, possibleDuplicate: ReportOutput['possible_duplicate']): ReportOutput {
    if (g.gate.symptom?.answer !== 'yes')
      return {
        finding_id: findingId,
        status: 'rejected_at_gate',
        possible_duplicate: null,
        message:
          g.gate.symptom?.answer === 'unclear'
            ? `Not recorded as a suspect yet: the symptom check couldn't tell (${this.d.maskText(g.gate.symptom.explanation)}). It is kept for review. If you can make the symptom clearer on screen, report it again.`
            : `Not recorded as a suspect: the screen doesn't show the symptom (${this.d.maskText(g.gate.symptom?.explanation ?? 'no answer')}). Check your last action really happened, then keep exploring.`,
      };
    return {
      finding_id: findingId,
      status: 'suspect',
      possible_duplicate: possibleDuplicate,
      message: possibleDuplicate
        ? `Recorded. It may duplicate "${possibleDuplicate.title}". Rover re-checks it on a fresh app. Keep exploring.`
        : 'Recorded with evidence. Rover re-checks it on a fresh app before anything is filed. Keep exploring.',
    };
  }

  /**
   * The gate's vision check failed (endpoint down): the report still goes to control, with no symptom check, so it is
   * kept (as rejected at the gate, with Retry repro) instead of lost with a tool error.
   */
  private reportUngated(a: ReportInput, findingId: string, at: StepAt, error: string): ReportOutput {
    const act = this.d.steps.lastAct;
    const shot = at.shot.ref;
    this.d.reporter.send({
      finding_id: findingId,
      step_id: at.stepId,
      screen_id: this.d.screenId(),
      title: a.title,
      severity: a.severity,
      expected: a.expected,
      actual: a.actual,
      reported_steps: a.steps,
      symptom_check: a.symptom_check,
      symptom_kind: a.symptom_kind ?? 'static',
      evidence: [
        { kind: 'screenshot', image: shot, step_id: at.stepId, caption: 'Screen when the suspect was reported' },
        { kind: 'step', step_id: at.stepId, caption: 'Step that led here' },
      ],
      gate: { act: act ? { step_id: act.stepId, verification: act.verification } : null, symptom: null },
    });
    return {
      finding_id: findingId,
      status: 'rejected_at_gate',
      possible_duplicate: null,
      message: `Kept for review, but not checked: the symptom check could not run (${this.d.maskText(error.slice(0, 200))}). Keep exploring.`,
    };
  }

  /** The step and screen a report is about: the latest step, or a fresh look when nothing has been seen yet. */
  private async reportedAt(): Promise<StepAt> {
    const seen = this.d.steps.latest();
    if (seen) return seen;
    await this.d.look();
    const looked = this.d.steps.latest();
    if (!looked) throw new Error('look() finished without recording a step');
    return looked;
  }

  /**
   * The last act and its verification for the suspect gate; `targetRect` (the acted-on element) is used to crop the
   * symptom check.
   */
  private lastActForGate(): Parameters<typeof runSuspectGate>[0]['lastAct'] {
    const v = this.d.steps.lastAct;
    return v
      ? {
          stepId: v.stepId,
          verification: v.verification,
          targetRect: v.targetRect,
          before: v.before,
          ...(v.firstTry ? { firstTry: v.firstTry } : {}),
        }
      : null;
  }
}
