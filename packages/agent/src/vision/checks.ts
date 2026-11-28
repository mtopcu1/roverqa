// Single-image vision checks: symptom yes/no (findings flow), grey-zone screen pick, deep-locate inside a crop.
import type { Rect } from '@roverqa/shared';
import { cropPng, pngSize, rectAround } from '../image/png.js';
import { extractJson, type VisionCaller } from './client.js';
import { parseVisualChecks, type VisualChecks } from './describe.js';

export interface SymptomAnswer {
  answer: 'yes' | 'no' | 'unclear';
  explanation: string;
  usage: { input: number; output: number };
  ms: number;
  /** Clipping / contrast answers, when asked (`vision_cost.ask_clipping_contrast`). */
  visual?: VisualChecks;
}

/**
 * The symptom question's prompt. What is visible comes first, then the answer: with the answer first, a small model
 * answered "no" to `Does the footer read "Showing 1-6 of 5"?` and explained "The footer reads 'Showing 1-6 of 5',
 * which is incorrect": the screen looked wrong, so it said no. In R2, 9 of 21 gate rejections were such answers.
 */
export function symptomPrompt(question: string, opts: { visualChecks?: boolean } = {}): string {
  // The extra questions come AFTER the answer, so they can't sway it.
  const extra = opts.visualChecks
    ? `, "clipping": "<is any content cut off, clipped or overlapping? 'no', or what>", "low_contrast": "<is any text hard to read (low contrast)? 'no', or which>"`
    : '';
  return `Answer a yes/no question about this screenshot. Judge only what is visible.
Question: ${question}
First describe what the screenshot shows for this question, then answer. The answer is "yes" when the screenshot shows what the question describes, even if that looks wrong or like a bug; "no" only when it shows something else.
Return ONLY JSON: {"explanation": "<one short sentence: what is visible>", "answer": "yes" | "no" | "unclear"${extra}}`;
}

/**
 * A yes/no answer as the model wrote it, normalised: case, spaces, quotes and trailing punctuation don't matter
 * ("Yes." is yes). Anything else is `unclear`, which a caller must never read as "no".
 */
export function normalizeAnswer(raw: unknown): 'yes' | 'no' | 'unclear' {
  const a = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^["'`\s]+|["'`.!?,;:\s]+$/g, '');
  return a === 'yes' || a === 'no' ? a : 'unclear';
}

/**
 * A yes/no reply that was cut off (`finish_reason: length`) is no answer: the JSON may stop right before the answer
 * field, or hold half of it. Thrown, so the attempt counts as a vision error, never as "no".
 */
function answered<R extends { finishReason?: string | null }>(r: R): R {
  if (r.finishReason === 'length') throw new Error('vision reply was cut off (finish_reason length): no answer');
  return r;
}

/** Clipping / contrast answers as a suffix for a check's explanation (the yes/no answer is never changed). */
export function visualNote(v: VisualChecks | undefined): string {
  if (!v) return '';
  const parts = [
    v.clipping ? `clipped or overlapping: ${v.clipping}` : null,
    v.low_contrast ? `hard to read: ${v.low_contrast}` : null,
  ].filter(Boolean);
  return parts.length ? ` (also seen: ${parts.join('; ')})` : '';
}

/**
 * The prompt of a change symptom: one question about two screenshots in one image, image 1 (left) before the trigger,
 * image 2 (right) after it. The same screen twice is an answer, not a missing click: "is the count the same in both?"
 * is "yes" when nothing changed.
 */
export function changePrompt(question: string): string {
  return `This image holds two screenshots of the same app side by side, split by a dark bar.
Image 1 (LEFT) is the screen BEFORE the action; image 2 (RIGHT) is the screen AFTER it.
Answer a yes/no question about them. Judge only what is visible; compare the two images where the question asks.
Question: ${question}
First describe what each image shows for this question, then answer. The answer is "yes" when the images show what the question describes, even if that looks wrong or like a bug, and also when both images look the same and that is what the question asks about; "no" only when they show something else.
Return ONLY JSON: {"explanation": "<one short sentence: image 1 shows …, image 2 shows …>", "answer": "yes" | "no" | "unclear"}`;
}

/** A change symptom's question on the before|after composite (`sideBySide(before, after)`). */
export async function checkChangeSymptom(vision: VisionCaller, composite: Buffer, question: string): Promise<SymptomAnswer> {
  const r = answered(await vision.call(composite, changePrompt(question), { json: true, maxTokens: 220 }));
  const j = (extractJson(r.text) ?? {}) as Record<string, unknown>;
  return {
    answer: normalizeAnswer(j.answer),
    explanation: String(j.explanation ?? r.text).slice(0, 500),
    usage: r.usage,
    ms: r.ms,
  };
}

/** "Does the screen show X?" on one (optionally cropped) image (SPEC §20, findings). */
export async function checkSymptom(
  vision: VisionCaller,
  png: Buffer,
  question: string,
  crop?: Rect | null,
  opts: { visualChecks?: boolean } = {},
): Promise<SymptomAnswer> {
  const image = crop ? cropPng(png, crop, 24).png : png;
  const r = answered(await vision.call(image, symptomPrompt(question, opts), { json: true, maxTokens: opts.visualChecks ? 260 : 200 }));
  const j = (extractJson(r.text) ?? {}) as Record<string, unknown>;
  return {
    answer: normalizeAnswer(j.answer),
    explanation: String(j.explanation ?? r.text).slice(0, 500),
    usage: r.usage,
    ms: r.ms,
    ...(opts.visualChecks ? { visual: parseVisualChecks(j) } : {}),
  };
}

export interface GreyZoneCandidate {
  screen_id: string;
  name: string;
  canonical_text: string;
}

/**
 * Grey zone (SPEC §7.3 step 3): the model sees the screenshot plus the candidates' canonical descriptions and
 * picks one or "none of these". "None" is always offered, against priming bias.
 */
export async function pickGreyZone(
  vision: VisionCaller,
  png: Buffer,
  candidates: GreyZoneCandidate[],
): Promise<{ choice: string | null; usage: { input: number; output: number }; ms: number }> {
  const list = candidates.map((c, i) => `${i + 1}. ${c.name}: ${c.canonical_text}`).join('\n');
  const r = await vision.call(
    png,
    `Which known screen is this screenshot? Compare the STRUCTURE (area, kind, title, overlay, layout), not the data.
${list}
0. None of these (a different screen)
Return ONLY JSON: {"choice": <number>}`,
    { json: true, maxTokens: 50 },
  );
  const j = (extractJson(r.text) ?? {}) as { choice?: number | string };
  const n = Number(j.choice);
  const picked = Number.isInteger(n) && n >= 1 && n <= candidates.length ? candidates[n - 1]!.screen_id : null;
  return { choice: picked, usage: r.usage, ms: r.ms };
}

/** Targets smaller than this (px, either side) get a second, cropped locate pass (SPEC §20 decisions). */
export const DEEP_LOCATE_MAX_PX = 50;
/** Smallest allowed correction window (px) around the first-pass centre. */
export const DEEP_LOCATE_MAX_NUDGE_PX = 24;
/** Side of the square crop the second pass looks at. */
export const DEEP_LOCATE_CROP_PX = 320;

export function needsDeepLocate(rect: Rect | null | undefined): boolean {
  return !!rect && (rect.width < DEEP_LOCATE_MAX_PX || rect.height < DEEP_LOCATE_MAX_PX);
}

/**
 * Deep-locate: crop around the first-pass hit and ask again for the element's box inside the crop.
 * Qwen-VL family models answer in 0-1000 normalised coordinates of the image they see; pixel answers are accepted
 * too. Returns the refined centre in full-screenshot pixels, or null when the model can't find it.
 */
export async function deepLocate(
  vision: VisionCaller,
  png: Buffer,
  prompt: string,
  firstPass: { center: [number, number]; rect?: Rect | null },
  opts: { cropPx?: number; normalised?: boolean } = {},
): Promise<{ center: [number, number]; rect: Rect; crop: Rect; usage: { input: number; output: number }; ms: number } | null> {
  const size = pngSize(png);
  const crop = rectAround(firstPass.center, opts.cropPx ?? DEEP_LOCATE_CROP_PX, size);
  const image = cropPng(png, crop).png;
  const r = await vision.call(
    image,
    `Find this UI element in the image: "${prompt}".
Return ONLY JSON: {"bbox_2d": [x1, y1, x2, y2]} for its bounding box, or {"bbox_2d": null} if it is not visible.`,
    { json: true, maxTokens: 80 },
  );
  const j = (extractJson(r.text) ?? {}) as { bbox_2d?: unknown };
  const b = j.bbox_2d;
  if (!Array.isArray(b) || b.length !== 4 || !b.every((x) => typeof x === 'number')) return null;
  let [x1, y1, x2, y2] = b as [number, number, number, number];
  const normalised = opts.normalised ?? true;
  if (normalised) {
    x1 = (x1 / 1000) * crop.width;
    x2 = (x2 / 1000) * crop.width;
    y1 = (y1 / 1000) * crop.height;
    y2 = (y2 / 1000) * crop.height;
  }
  if (x2 <= x1 || y2 <= y1) return null;
  const rect: Rect = {
    left: Math.round(crop.left + x1),
    top: Math.round(crop.top + y1),
    width: Math.round(x2 - x1),
    height: Math.round(y2 - y1),
  };
  const center: [number, number] = [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
  // A crop loses context (a row's label may sit outside it), so the second pass may only NUDGE the first hit,
  // never jump to another element: reject centres further than the first-pass target's own size.
  const fr = firstPass.rect;
  if (fr) {
    // Live check (W2): free nudges of up to the target's own size moved taps off 16-px text links (and onto a
    // floating button next to "Next"). A refinement must stay inside the first-pass box.
    const inside = center[0] >= fr.left && center[0] <= fr.left + fr.width && center[1] >= fr.top && center[1] <= fr.top + fr.height;
    if (!inside) return null;
  } else if (
    Math.abs(center[0] - firstPass.center[0]) > DEEP_LOCATE_MAX_NUDGE_PX ||
    Math.abs(center[1] - firstPass.center[1]) > DEEP_LOCATE_MAX_NUDGE_PX
  ) {
    return null;
  }
  return { center, rect, crop, usage: r.usage, ms: r.ms };
}
