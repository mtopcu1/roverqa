// What the agent says it saw leaves the agent one way: as a `Report` record on the session's stream
// (docs/reference/engine-contract.md), at the stream's last input. The record carries the agent's words and the
// answers to its own checks as measurements. The agent decides nothing there: the record is sent whatever the checks
// answered, a check that was unclear or could not run is a measurement with an unknown answer, and control makes a lead
// of the record and checks it. Credential values in any text the report carries (the brain's words, the vision
// answers) are replaced by their `{{cred:name}}` references before the record leaves the agent (spec §10).
import {
  type ImageRef,
  type InputId,
  known,
  type McpToolInput,
  type McpToolOutput,
  type Measurement,
  newRecordId,
  RECORD_TEXT_MAX,
  Report,
  type ReportId,
  type ResponseTiming,
  type StreamId,
  type StreamRecord,
  type VisionCostPolicy,
} from '@roverqa/shared';
import { maskAgentText, type NamedValue } from '../masking/credentials.js';
import { type Asked, askSymptom } from '../repro/gate.js';
import { measurement, readAnswer, unreadAnswer } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';
import type { ControlLink } from './link.js';
import type { Shot, StepAt, StepRecorder } from './steps.js';

/** The session's stream of records, as a report needs it. */
export interface ReportStream {
  readonly stream: StreamId;
  /** The last input written to the stream; null when it has none yet. */
  lastInputId(): InputId | null;
  send(record: StreamRecord): void;
}

export interface SuspectReporterContext {
  credentials: readonly NamedValue[];
}

/** What a report says: the agent's words, and what it measured. */
export interface Said {
  what: string;
  expected: string;
}

/**
 * The session's one way to send a report: as a record on the stream, with every text masked. A session without a
 * stream (control said it takes no records) has nowhere to send a report; the reporter then says so in its reply.
 */
export class SuspectReporter {
  constructor(
    private readonly ctx: SuspectReporterContext,
    private readonly reports: ReportStream | null,
  ) {}

  /** Mask credential values at any length (what the brain wrote may quote one). */
  mask(text: string): string {
    return maskAgentText(text, this.ctx.credentials);
  }

  /**
   * One report as a record on the stream, at the stream's last input. Sent whatever the measurements say. A report
   * that is not a valid record (no input to name yet) is sent on as it is, rejected. Returns the record's id, or null
   * when the session has no stream.
   */
  record(said: Said, measurements: Measurement[]): ReportId | null {
    const s = this.reports;
    if (!s) return null;
    const fit = (t: string) => this.mask(t).slice(0, RECORD_TEXT_MAX);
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
      return parsed.data.id;
    }
    const reason = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    s.send({ type: 'rejected', rejected: { stream: s.stream, kind: 'report', reason: reason.slice(0, RECORD_TEXT_MAX), raw: candidate } });
    return candidate.id;
  }
}

type GateResult = Asked;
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
  /** The described screen. */
  screenId(): string | null;
  /** Mask credential values in text the brain is told. */
  maskText(text: string): string;
}

/** A first visible change slower than the threshold, measured on one act. */
export interface SlowResponse {
  stepId: string;
  instruction: string;
  screen: { key: string; id: string | null; name: string | null };
  response: ResponseTiming;
  before: Shot;
  /** Last frame of the grace period with no change yet. */
  quiet: Shot | null;
  changed: Shot;
}

/**
 * The session's reports: the brain's reports with the answer to their one question, reports whose question could not
 * be asked, and slow responses Rover measures itself. Every report is sent, at the step it was made. Keeps the titles
 * for the context-reset brief.
 */
export class SuspectFlow {
  /** Report titles so far (masked), for the session journal. */
  readonly titles: string[] = [];
  /** Slow responses raised in this session (screen + instruction), so a slow element is reported once. */
  private readonly slowRaised = new Set<string>();

  constructor(private readonly d: SuspectFlowDeps) {}

  /**
   * A first visible change later than `slow_response_ms` (docs/findings.md#slow-response): Rover reports it itself,
   * with the time as a timing measurement (no vision check), once per element and screen in a session. The checker
   * measures it again on a fresh app before anything is filed.
   */
  raiseSlowResponse(s: SlowResponse): void {
    const key = `${s.screen.key}|${s.instruction.trim().toLowerCase()}`;
    if (this.slowRaised.has(key)) return;
    this.slowRaised.add(key);
    this.d.steps.count('slow_response_suspects');
    const { response, before, quiet, changed } = s;
    const what = this.d.reporter.mask(s.instruction);
    const ms = response.response_ms ?? 0;
    const image = quiet ?? before;
    for (const shot of [before, image, changed]) this.d.store(shot);
    this.titles.push(`Slow response: ${what}`.slice(0, 120));
    this.d.reporter.record(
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
  }

  /** The brain's report: ask its one question, send the report with the answer as a measurement, and tell the brain. */
  async report(a: ReportInput): Promise<ReportOutput> {
    const at = await this.reportedAt();
    this.titles.push(this.d.reporter.mask(a.title).slice(0, 120));
    const said: Said = { what: a.actual, expected: a.expected };
    let g: GateResult;
    try {
      g = await this.gate(a, at);
    } catch (e) {
      // The check could not run: its one question still travels, with the reason it has no answer.
      this.d.store(at.shot);
      const id = this.d.reporter.record(said, [this.asked(a.symptom_check, [at.shot.ref], unreadAnswer(e))]);
      return this.reply(id, 'Sent, but not checked: the symptom question could not be asked. Keep exploring.');
    }
    const id = this.d.reporter.record(said, this.measurements(g));
    this.noteGate(g, at.shot);
    return this.reply(id, this.answerText(g));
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

  /** The report's one question (full screenshot by default), with the last act's verification beside it. */
  private gate(a: ReportInput, at: StepAt): Promise<GateResult> {
    return askSymptom({
      vision: this.d.vision,
      png: at.shot.png,
      shot: at.shot.ref,
      question: this.d.reporter.mask(a.symptom_check),
      lastAct: this.lastActForGate(),
      decisionOnFull: this.d.cost.symptom_decision_on_full,
      visualChecks: this.d.cost.ask_clipping_contrast,
      kind: a.symptom_kind ?? 'static',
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
   * What the brain is told about its report: the answer to its question, as the measurement says it. The report was
   * sent either way; what becomes of it is control's to decide.
   */
  private answerText(g: GateResult): string {
    const answer = g.gate.symptom?.answer;
    const why = this.d.maskText(g.gate.symptom?.explanation ?? 'no answer');
    if (answer === 'yes') return 'Recorded with evidence. Rover checks it on a fresh app before anything is filed. Keep exploring.';
    if (answer === 'unclear')
      return `Sent with the answer "unclear" to your symptom question (${why}). If you can make the symptom clearer on screen, report it again.`;
    return `Sent with the answer "no" to your symptom question (${why}). Check your last action really happened, then keep exploring.`;
  }

  private reply(id: ReportId | null, message: string): ReportOutput {
    if (id) return { report_id: id, message };
    return { report_id: null, message: 'Not sent: this control takes no reports from this agent. Keep exploring.' };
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

  /** The last act and its verification, to go with the question; `targetRect` (the acted-on element) crops it. */
  private lastActForGate(): Parameters<typeof askSymptom>[0]['lastAct'] {
    const v = this.d.steps.lastAct;
    return v ? { stepId: v.stepId, verification: v.verification, targetRect: v.targetRect, before: v.before } : null;
  }
}
