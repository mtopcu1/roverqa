// The agent half of the suspect gate (SPEC §22): before a report is sent, check the claimed symptom with one
// yes/no vision question on the relevant crop, and attach the last act's verification. Control decides with
// these facts whether the report becomes a `suspect` or `rejected_at_gate`.
import type { ActVerification, ImageRef, Rect, SuspectGate } from '@roverqa/shared';
import { cropPng, imageRefFor, pngSize } from '../image/png.js';
import { checkSymptom, type SymptomAnswer } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';

/** Smallest crop around the acted-on element: big enough to keep its label, message or row in view. */
export const SYMPTOM_CROP_MIN = { width: 640, height: 360 };

export interface SymptomCheckResult {
  check: NonNullable<SuspectGate['symptom']>;
  /** PNG bytes of `check.image` (upload them as a blob). */
  png: Buffer;
  /** Vision calls made (1 or 2) with their usage. */
  calls: SymptomAnswer[];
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
 * Ask the symptom question on the crop first (vision cost rule 3); if the crop doesn't show it, ask once more on the
 * full screenshot, because the symptom may sit elsewhere (a toast, a counter in the footer).
 */
export async function checkSymptomOn(
  vision: VisionCaller,
  png: Buffer,
  shot: ImageRef,
  question: string,
  region: Rect | null,
): Promise<SymptomCheckResult> {
  const calls: SymptomAnswer[] = [];
  if (region) {
    const crop = cropPng(png, region);
    const a = await checkSymptom(vision, crop.png, question);
    calls.push(a);
    if (a.answer === 'yes')
      return {
        check: {
          question,
          answer: 'yes',
          explanation: a.explanation,
          image: imageRefFor(crop.png, { crop_of: { sha256: shot.sha256, rect: crop.rect } }),
        },
        png: crop.png,
        calls,
      };
  }
  const a = await checkSymptom(vision, png, question);
  calls.push(a);
  return { check: { question, answer: a.answer, explanation: a.explanation, image: shot }, png, calls };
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
    /** Second click: the screen after the act's first try (the retry on the same element changed it afterwards). */
    firstTry?: { png: Buffer; ref: ImageRef };
  } | null;
}

export async function runSuspectGate(i: GateInput): Promise<{ gate: SuspectGate; symptom: SymptomCheckResult }> {
  const size = pngSize(i.png);
  const region = i.lastAct?.targetRect ? symptomCrop(i.lastAct.targetRect, size) : null;
  // A "needs two clicks" symptom shows after the first try, not on the current screen (the retry was the 2nd click).
  const first = i.lastAct?.firstTry;
  let symptom = first ? await checkSymptomOn(i.vision, first.png, first.ref, i.question, region) : null;
  if (symptom?.check.answer !== 'yes') {
    const now = await checkSymptomOn(i.vision, i.png, i.shot, i.question, region);
    symptom = symptom ? { ...now, calls: [...symptom.calls, ...now.calls] } : now;
  }
  return {
    gate: { act: i.lastAct ? { step_id: i.lastAct.stepId, verification: i.lastAct.verification } : null, symptom: symptom.check },
    symptom,
  };
}
