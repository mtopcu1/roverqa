// The agent half of the suspect gate (SPEC §22): before a report is sent, check the claimed symptom with one
// yes/no vision question on the full screenshot (or, legacy, the relevant crop first), and attach the last act's verification. Control decides with
// these facts whether the report becomes a `suspect` or `rejected_at_gate`.
import type { ActVerification, ImageRef, Rect, SuspectGate, SymptomKind } from '@roverqa/shared';
import { classifyChange, pixelDiff } from '../explore/diff.js';
import { cropPng, imageRefFor, pngSize, sideBySide } from '../image/png.js';
import { checkChangeSymptom, checkSymptom, type SymptomAnswer, visualNote } from '../vision/checks.js';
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
    const a = await checkSymptom(vision, crop.png, question, null, opts);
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
    const a = await checkSymptom(vision, png, question, null, opts);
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
  const a = await checkChangeSymptom(vision, sideBySide(before.png, after.png), question);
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
  const b = await checkSymptom(vision, img.png, question);
  after.calls.push(b);
  const already = b.answer === 'yes';
  return {
    ...after,
    beforePng: img.png,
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
}

export async function runSuspectGate(i: GateInput): Promise<{ gate: SuspectGate; symptom: SymptomCheckResult }> {
  // A change symptom compares the screen before the last act with the current one in one question. Before == after is
  // the evidence (the count didn't drop), so it is never filtered out as "no change" or "already visible".
  if (i.kind === 'change' && i.lastAct?.before) {
    const symptom = await checkChangeOn(i.vision, { png: i.png, ref: i.shot }, i.lastAct.before, i.question);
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
  return {
    gate: { act: i.lastAct ? { step_id: i.lastAct.stepId, verification: i.lastAct.verification } : null, symptom: symptom.check },
    symptom,
  };
}
