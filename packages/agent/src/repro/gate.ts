// The agent half of the suspect gate (SPEC §22): before a report is sent, check the claimed symptom with one
// yes/no vision question on the full screenshot (or, legacy, the relevant crop first), and attach the last act's verification. Control decides with
// these facts whether the report becomes a `suspect` or `rejected_at_gate`.
import type { ActVerification, ImageRef, Rect, SuspectGate, SymptomKind } from '@roverqa/shared';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import { cropPng, imageRefFor, pngSize, sideBySide } from '../image/png.js';
import {
  asked,
  checkChangeSymptom,
  checkSameView,
  checkSymptom,
  SAME_VIEW_QUESTION,
  type SymptomAnswer,
  visualNote,
} from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';

/** Smallest crop around the acted-on element: big enough to keep its label, message or row in view. */
export const SYMPTOM_CROP_MIN = { width: 640, height: 360 };

export interface SymptomCheckResult {
  check: NonNullable<SuspectGate['symptom']>;
  /** PNG bytes of `check.image` (upload them as a blob). */
  png: Buffer;
  /** PNG bytes of `check.before_image`, when the before/after comparison ran (upload them too). */
  beforePng?: Buffer;
  /** Vision calls made (1 or 2) with their usage. */
  calls: SymptomAnswer[];
  /** Calls asked on a crop, and crops that didn't show the symptom and fell back to the full screenshot. */
  crops: number;
  cropFallbacks: number;
  /** Static: the symptom was already on the screen before the last act (the answer is then "unclear"). */
  alreadyVisible?: boolean;
}

export interface SymptomCheckOptions {
  /**
   * vision_cost.symptom_decision_on_full (default): ask on the full screenshot only, so the decision never depends
   * on whether a crop region was right. Off: the older crop-first order, where a crop "yes" is final.
   */
  decisionOnFull?: boolean;
  /** Also ask the clipping / contrast questions (noted in the explanation; the yes/no answer is unaffected). */
  visualChecks?: boolean;
}

/** A region of at least SYMPTOM_CROP_MIN centred on `rect`, clamped to the screenshot. */
export function symptomCrop(rect: Rect, size: { width: number; height: number }): Rect {
  const w = Math.min(size.width, Math.max(SYMPTOM_CROP_MIN.width, rect.width * 2));
  const h = Math.min(size.height, Math.max(SYMPTOM_CROP_MIN.height, rect.height * 3));
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const left = Math.round(Math.min(Math.max(0, cx - w / 2), size.width - w));
  const top = Math.round(Math.min(Math.max(0, cy - h / 2), size.height - h));
  return { left, top, width: Math.round(w), height: Math.round(h) };
}

/**
 * Ask the symptom question on the full screenshot (default, `decisionOnFull`). Legacy order (vision cost rule 3):
 * the crop first; if the crop doesn't show it, once more on the full screenshot, because the symptom may sit
 * elsewhere (a toast, a counter in the footer).
 *
 * With `before` (the screen right before the trigger), a "yes" is compared: the same question on the same region of
 * the before image. If the symptom was already there, the trigger didn't cause it (often a missed click), so the
 * answer becomes "unclear" and the gate does not pass it.
 */
export async function checkSymptomOn(
  vision: VisionCaller,
  png: Buffer,
  shot: ImageRef,
  question: string,
  region: Rect | null,
  before: { png: Buffer; ref: ImageRef } | null = null,
  opts: SymptomCheckOptions = {},
): Promise<SymptomCheckResult> {
  const calls: SymptomAnswer[] = [];
  let result: SymptomCheckResult | null = null;
  let used: Rect | null = null;
  let crops = 0;
  let cropFallbacks = 0;
  if (region && !opts.decisionOnFull) {
    const crop = cropPng(png, region);
    const a = asked(await checkSymptom(vision, crop.png, question, null, opts), question, [{ png, ref: shot }]);
    calls.push(a);
    crops++;
    if (a.answer !== 'yes') cropFallbacks++;
    if (a.answer === 'yes') {
      used = crop.rect;
      result = {
        check: {
          question,
          answer: 'yes',
          explanation: a.explanation + visualNote(a.visual),
          image: imageRefFor(crop.png, { crop_of: { sha256: shot.sha256, rect: crop.rect } }),
        },
        png: crop.png,
        calls,
        crops,
        cropFallbacks,
      };
    }
  }
  if (!result) {
    const a = asked(await checkSymptom(vision, png, question, null, opts), question, [{ png, ref: shot }]);
    calls.push(a);
    result = {
      check: { question, answer: a.answer, explanation: a.explanation + visualNote(a.visual), image: shot },
      png,
      calls,
      crops,
      cropFallbacks,
    };
  }
  if (!before || result.check.answer !== 'yes') return result;
  return compareBefore(vision, result, before, question, used);
}

/**
 * A change symptom: one question about the before and after screens together (before | after, side by side). There is
 * no "already visible before" rule here: an after screen that looks like the before screen (a count that didn't drop,
 * still signed in) is the evidence, not a missed click.
 */
export async function checkChangeOn(
  vision: VisionCaller,
  after: { png: Buffer; ref: ImageRef },
  before: { png: Buffer; ref: ImageRef },
  question: string,
): Promise<SymptomCheckResult> {
  const a = asked(await checkChangeSymptom(vision, sideBySide(before.png, after.png), question), question, [before, after]);
  return {
    check: { question, answer: a.answer, explanation: a.explanation, image: after.ref, before_image: before.ref, kind: 'change' },
    png: after.png,
    beforePng: before.png,
    calls: [a],
    crops: 0,
    cropFallbacks: 0,
  };
}

async function compareBefore(
  vision: VisionCaller,
  after: SymptomCheckResult,
  before: { png: Buffer; ref: ImageRef },
  question: string,
  rect: Rect | null,
): Promise<SymptomCheckResult> {
  const size = pngSize(before.png);
  const same = rect && rect.left + rect.width <= size.width && rect.top + rect.height <= size.height;
  const img = same ? cropPng(before.png, rect) : { png: before.png, rect: null };
  const ref = same ? imageRefFor(img.png, { crop_of: { sha256: before.ref.sha256, rect: img.rect! } }) : before.ref;
  const b = asked(await checkSymptom(vision, img.png, question), question, [before]);
  after.calls.push(b);
  const already = b.answer === 'yes';
  return {
    ...after,
    beforePng: img.png,
    alreadyVisible: already,
    check: {
      ...after.check,
      answer: already ? 'unclear' : 'yes',
      explanation: already
        ? `Already visible before the trigger, so the trigger did not cause it: ${b.explanation}`
        : `${after.check.explanation} (not visible before the trigger)`,
      before_image: ref,
    },
  };
}

/**
 * Attach the same region of the screen before the trigger to a static check as evidence, without asking about it.
 * The replay of a static symptom never asks "already visible before?": a reproduced static bug is the symptom on the
 * screen at the end of the path, whatever was on it before (the gate's walk-back already chose the trigger).
 */
export function withBefore(r: SymptomCheckResult, before: { png: Buffer; ref: ImageRef } | null): SymptomCheckResult {
  if (!before || r.check.answer !== 'yes') return r;
  const rect = r.check.image.crop_of?.rect ?? null;
  const size = pngSize(before.png);
  const same = rect && rect.left + rect.width <= size.width && rect.top + rect.height <= size.height;
  const img = same ? cropPng(before.png, rect) : { png: before.png, rect: null };
  const ref = same ? imageRefFor(img.png, { crop_of: { sha256: before.ref.sha256, rect: img.rect! } }) : before.ref;
  return { ...r, beforePng: img.png, check: { ...r.check, before_image: ref } };
}

export interface GateInput {
  vision: VisionCaller;
  /** Current screenshot (the screen the brain is reporting about). */
  png: Buffer;
  shot: ImageRef;
  question: string;
  /** The last act of the session with its verification, if any. */
  lastAct: {
    stepId: string;
    verification: ActVerification;
    targetRect?: Rect | null;
    /** The screen right before the last act, for the before/after comparison. */
    before?: { png: Buffer; ref: ImageRef } | null;
    /** Second click or no reaction: the screen at the end of the grace period after the act's first try. */
    firstTry?: { png: Buffer; ref: ImageRef };
  } | null;
  /** See SymptomCheckOptions.decisionOnFull. */
  decisionOnFull?: boolean;
  /** Also ask the clipping / contrast questions (noted in the explanation; the yes/no answer is unaffected). */
  visualChecks?: boolean;
  /** static (default) or change: before vs after the last act in one question. */
  kind?: SymptomKind;
  /**
   * The session's recorded steps (acts and scrolls), oldest first, and the screen the report is about. A static
   * symptom already visible before the last act walks back through them to the step that first showed it.
   */
  history?: RecordedStep[];
  screenId?: string | null;
}

/** One recorded step of the session that can change the screen (an act or a scroll), for the walk-back. */
export interface RecordedStep {
  stepId: string;
  /** The act's verification; null for a scroll. */
  verification: ActVerification | null;
  instruction?: string;
  before: { png: Buffer; ref: ImageRef };
  after: { png: Buffer; ref: ImageRef };
  /** Screen after the step (null when unknown). */
  screenId: string | null;
}

export interface WalkBack {
  /** The earliest step whose after frame shows the symptom; null when the newest one doesn't show it. */
  step: RecordedStep | null;
  /** The symptom was on the first captured frame of this screen: the step is the one that arrived here. */
  onArrival: boolean;
  calls: SymptomAnswer[];
}

/**
 * A static symptom that was already on the screen before the last act was not caused by that act. It moves the
 * trigger instead of rejecting the report: ask the same question on the after frames of the session's recorded steps,
 * newest first, only while they are on the report's screen and only until the first frame where it is absent (one
 * vision call per step, the cheapest walk). The earliest step whose after frame shows it is the trigger, whatever kind
 * of step it is (click, select, typing, scroll, navigation). Visible on the first captured frame of this screen: the
 * trigger is the step that arrived here (a stateless case for layer 1). Earlier state changes it depends on are added
 * back by the repro layers (layer 2), so a scroll that only reveals an older bug is a valid trigger too.
 */
export async function walkBackTrigger(
  vision: VisionCaller,
  question: string,
  steps: RecordedStep[],
  screenId: string | null,
): Promise<WalkBack> {
  const calls: SymptomAnswer[] = [];
  let earliest = -1;
  let onArrival = true;
  for (let k = steps.length - 1; k >= 0; k--) {
    const s = steps[k]!;
    if (screenId && s.screenId && s.screenId !== screenId) break;
    const a = asked(await checkSymptom(vision, s.after.png, question), question, [s.after]);
    calls.push(a);
    if (a.answer !== 'yes') {
      onArrival = false;
      break;
    }
    earliest = k;
  }
  return earliest < 0 ? { step: null, onArrival: false, calls } : { step: steps[earliest]!, onArrival, calls };
}

export interface GateOutcome {
  gate: SuspectGate;
  symptom: SymptomCheckResult;
  /** Set when the walk-back moved the trigger to an earlier step. */
  triggerStepId?: string;
}

export async function runSuspectGate(i: GateInput): Promise<GateOutcome> {
  // A change symptom compares the screen before the last act with the current one in one question. Before == after is
  // the evidence (the count didn't drop), so it is never filtered out as "no change" or "already visible".
  // Like the static path, the frame after the first try is judged first: after a second click or no reaction the
  // current screen may already show the change the first click should have made. The reported image is the judged frame.
  if (i.kind === 'change' && i.lastAct?.before) {
    const first = i.lastAct.firstTry;
    const base = await comparableBefore(i, i.lastAct.before, first ?? { png: i.png, ref: i.shot });
    let symptom = first ? await checkChangeOn(i.vision, first, base.frame, i.question) : null;
    if (symptom?.check.answer !== 'yes') {
      const now = await checkChangeOn(i.vision, { png: i.png, ref: i.shot }, base.frame, i.question);
      symptom = symptom ? { ...now, calls: [...symptom.calls, ...now.calls] } : now;
    }
    symptom = { ...symptom, calls: [...base.calls, ...symptom.calls] };
    const prev = symptom.check.answer === 'no' ? stepBefore(i) : null;
    if (prev) {
      const then = await checkChangeOn(i.vision, prev.after, prev.before, i.question);
      const calls = [...symptom.calls, ...then.calls];
      if (then.check.answer === 'yes') return movedTo(prev, { ...then, calls }, confirmedLate(prev));
      symptom = { ...symptom, calls };
    }
    return {
      gate: { act: { step_id: i.lastAct.stepId, verification: i.lastAct.verification }, symptom: symptom.check },
      symptom,
    };
  }
  const size = pngSize(i.png);
  const region = i.lastAct?.targetRect ? symptomCrop(i.lastAct.targetRect, size) : null;
  // A "needs two clicks" or "no reaction" symptom shows after the first try, not on the current screen (the retry was
  // the 2nd click). `firstTry` is the frame at the END of the grace period (still no change after grace_ms), never the
  // first after-screenshot: a screen that is only slow to render must not confirm "the app ignores the first click".
  // Each check compares with the screen before the act (a symptom already there is not the act's doing), but only
  // when the checked screen differs from it: the first try changed nothing by definition, so comparing it with the
  // before screen would always answer "already visible" and hide every second-click bug.
  const before = i.lastAct?.before ?? null;
  const beforeFor = (png: Buffer) => (before && classifyChange(pixelDiff(before.png, png)) !== 'none' ? before : null);
  const first = i.lastAct?.firstTry;
  const opts: SymptomCheckOptions = { decisionOnFull: i.decisionOnFull, visualChecks: !!i.visualChecks };
  let symptom = first ? await checkSymptomOn(i.vision, first.png, first.ref, i.question, region, beforeFor(first.png), opts) : null;
  if (symptom?.check.answer !== 'yes') {
    const now = await checkSymptomOn(i.vision, i.png, i.shot, i.question, region, beforeFor(i.png), opts);
    symptom = symptom
      ? {
          ...now,
          calls: [...symptom.calls, ...now.calls],
          crops: symptom.crops + now.crops,
          cropFallbacks: symptom.cropFallbacks + now.cropFallbacks,
        }
      : now;
  }
  // Static, absent now: the report came one step late, after a step that confirmed it (a reload, a second look) and
  // took it away. The step before the last act is judged instead and becomes the trigger when it shows the symptom.
  const prev = symptom.check.answer === 'no' ? stepBefore(i) : null;
  if (prev) {
    const then = await checkSymptomOn(i.vision, prev.after.png, prev.after.ref, i.question, null, null, opts);
    const calls = [...symptom.calls, ...then.calls];
    if (then.check.answer === 'yes') return movedTo(prev, withBefore({ ...then, calls }, prev.before), confirmedLate(prev));
    symptom = { ...symptom, calls };
  }
  // Static: "already visible before the trigger" is never a rejection; it moves the trigger to an earlier step.
  if (symptom.alreadyVisible) {
    const w = i.history?.length ? await walkBackTrigger(i.vision, i.question, i.history, i.screenId ?? null) : null;
    const calls = [...symptom.calls, ...(w?.calls ?? [])];
    const t = w?.step;
    if (!t) {
      // No recorded step shows it (or none recorded): keep the last act as the trigger; the repro decides.
      symptom = {
        ...symptom,
        calls,
        alreadyVisible: false,
        check: { ...symptom.check, answer: 'yes', explanation: `${symptom.check.explanation} (kept the last act as the trigger)` },
      };
    } else {
      const at = t.instruction ? ` "${t.instruction.slice(0, 80)}"` : '';
      const moved = { ...symptom, calls, png: t.after.png, beforePng: t.before.png, alreadyVisible: false };
      return movedTo(
        t,
        { ...moved, check: { question: i.question, answer: 'yes', explanation: '', image: t.after.ref, before_image: t.before.ref } },
        w.onArrival
          ? `Visible as soon as the screen was reached: the trigger is the step that arrived here${at}.`
          : `First visible after an earlier step${at}: the trigger moved there (not visible before it).`,
      );
    }
  }
  return {
    gate: { act: i.lastAct ? { step_id: i.lastAct.stepId, verification: i.lastAct.verification } : null, symptom: symptom.check },
    symptom,
  };
}

/** At most this many earlier frames of the report's screen are asked whether they show its view state. */
export const BASELINE_CANDIDATES = 4;

/** The frame a change symptom is compared with, and the calls that picked it. */
interface Baseline {
  frame: { png: Buffer; ref: ImageRef };
  calls: SymptomAnswer[];
}

/**
 * A change symptom is about the report's screen, so it is compared with that screen in the same view state (filters,
 * search, tab, sort, page) before the trigger. The last act's own before frame is that frame when the act started on
 * the report's screen. When the act came back to it from another screen (open a task, delete it, back on the list),
 * the earlier frames of the report's screen are asked newest first whether they show the after frame's view state;
 * the first that does is the baseline (else the newest). A frame equal to the report's frame is never a baseline (the
 * act opened a view the session saw before: its own before frame is the one). No earlier frame: the act's own.
 */
async function comparableBefore(
  i: GateInput,
  before: { png: Buffer; ref: ImageRef },
  after: { png: Buffer; ref: ImageRef },
): Promise<Baseline> {
  const own: Baseline = { frame: before, calls: [] };
  const h = i.history ?? [];
  const k = h.findIndex((s) => s.stepId === i.lastAct?.stepId);
  const prev = k > 0 ? h[k - 1] : undefined;
  if (!i.screenId || !prev?.screenId || prev.screenId === i.screenId) return own;
  const seen = new Set([after.ref.sha256]);
  const candidates: number[] = [];
  for (let j = k - 1; j >= 0 && candidates.length < BASELINE_CANDIDATES; j--) {
    const s = h[j]!;
    if (s.screenId !== i.screenId || seen.has(s.after.ref.sha256)) continue;
    seen.add(s.after.ref.sha256);
    candidates.push(j);
  }
  if (candidates.length === 0) return own;
  const calls: SymptomAnswer[] = [];
  let pick = candidates[0]!;
  for (const j of candidates) {
    const candidate = h[j]!.after;
    const a = asked(await checkSameView(i.vision, sideBySide(candidate.png, after.png)), SAME_VIEW_QUESTION, [candidate, after]);
    calls.push(a);
    if (a.answer === 'yes') {
      pick = j;
      break;
    }
  }
  return { frame: h[pick]!.after, calls };
}

/** The step right before the last act, on the report's screen: where a symptom the last act took away was shown. */
function stepBefore(i: GateInput): RecordedStep | null {
  const h = i.history ?? [];
  const k = h.findIndex((s) => s.stepId === i.lastAct?.stepId);
  const prev = k > 0 ? (h[k - 1] as RecordedStep) : null;
  return prev && (!i.screenId || !prev.screenId || prev.screenId === i.screenId) ? prev : null;
}

const confirmedLate = (t: RecordedStep) =>
  `Shown after the step before the last one${t.instruction ? ` "${t.instruction.slice(0, 80)}"` : ''}, gone by the report: the trigger moved there.`;

/** The gate's outcome with the trigger moved to an earlier recorded step that shows the symptom. */
function movedTo(t: RecordedStep, symptom: SymptomCheckResult, explanation: string): GateOutcome {
  const check = { ...symptom.check, answer: 'yes' as const, explanation: `${explanation} ${symptom.check.explanation}`.trim() };
  return {
    gate: { act: t.verification ? { step_id: t.stepId, verification: t.verification } : null, symptom: check },
    symptom: { ...symptom, check },
    triggerStepId: t.stepId,
  };
}
