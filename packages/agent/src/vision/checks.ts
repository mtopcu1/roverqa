// Single-image vision checks: symptom yes/no (findings flow), grey-zone screen pick. And what such a check is on a
// record (docs/reference/engine-contract.md): a measurement, one question asked of one or more frames and its answer.
// A clear yes or no is the answer; anything else is an unknown with its reason. Nothing here decides what an answer means.
import {
  errorMessage,
  FrameHash,
  type ImageRef,
  type InfraErrorKind,
  infraErrorLine,
  infraUnknown,
  known,
  type Measurement,
  newRecordId,
  type Rect,
  type Unknown,
  type UnknownInfra,
  unknown,
} from '@roverqa/shared';
import { cropPng } from '../image/png.js';
import { extractJson, type VisionCaller } from './client.js';
import { parseVisualChecks, type VisualChecks } from './describe.js';
import { infraOf } from './infra.js';

/** What one vision call was asked: the question and the frames it was asked of (a crop counts as its frame). */
export interface Asked {
  question: string;
  frames: { png: Buffer; ref: ImageRef }[];
}

export interface SymptomAnswer {
  answer: 'yes' | 'no' | 'unclear';
  explanation: string;
  usage: { input: number; output: number };
  ms: number;
  /** Clipping / contrast answers, when asked (`vision_cost.ask_clipping_contrast`). */
  visual?: VisualChecks;
  /** Set by the caller that knows the frames (`asked`): the call can then travel as a measurement. */
  asked?: Asked;
}

/** Note on an answer what it was asked of. Returns the same answer. */
export function asked(a: SymptomAnswer, question: string, frames: Asked['frames']): SymptomAnswer {
  a.asked = { question, frames };
  return a;
}

/** The question of the same-view check, as a measurement states it. */
export const SAME_VIEW_QUESTION = 'Do the two frames show the same view of the screen (the same filters, tab, sort and page)?';

/**
 * A clear answer of an instrument carries no score of its own: the reading was clear. How far an instrument can be
 * trusted is for the reader of the record to decide, from the instrument's name.
 */
const CLEAR_READING = 1;

/** How a service failure reads as the reason of an unknown: what is not a refusal or a timeout is an outage. */
const INFRA_KIND: Record<InfraErrorKind, UnknownInfra['kind']> = {
  budget: 'budget',
  auth: 'auth',
  timeout: 'timeout',
  rate_limit: 'outage',
  server: 'outage',
  network: 'outage',
};

/** Why a check that threw has no answer: the service that failed, or a reader that did not get a reading. */
export function unreadAnswer(e: unknown): Unknown {
  const infra = infraOf(e);
  return infra
    ? infraUnknown({ service: infra.service, kind: INFRA_KIND[infra.kind] }, infraErrorLine(infra))
    : unknown('not_read', errorMessage(e));
}

/** The answer of a vision call as a measurement states it: yes or no, or unknown when the model could not tell. */
export function readAnswer(a: Pick<SymptomAnswer, 'answer' | 'explanation'>): Measurement['answer'] {
  return a.answer === 'unclear' ? unknown('ambiguous', a.explanation) : known(a.answer, CLEAR_READING, 'vision_question');
}

/** One measurement. `mask`: for the texts in it (a question the brain wrote, what the model read off the screen). */
export function measurement(
  instrument: Measurement['instrument'],
  question: string,
  frames: readonly ImageRef[],
  answer: Measurement['answer'],
  mask: (text: string) => string = (t) => t,
): Measurement {
  const masked = answer.known || answer.detail === undefined ? answer : { ...answer, detail: mask(answer.detail) };
  return {
    id: newRecordId('measurement'),
    instrument,
    question: mask(question),
    frames: frames.map((f) => FrameHash.parse(f.sha256)),
    answer: masked,
  };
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

/**
 * Same view, same state: whether two screenshots show the same screen with the same view settings (filters, search,
 * tab, sort, page), whatever the data in it. Picks the frame a change symptom is compared with.
 */
export function sameViewPrompt(): string {
  return `This image holds two screenshots of the same app side by side, split by a dark bar.
Do both show the same screen in the same view state: the same page, with the same filters, search text, selected tab, sort order and page of any list? Ignore the data itself (rows, counts, values, messages) and any dialog or notification on top.
Return ONLY JSON: {"explanation": "<one short sentence naming the view state of each image>", "answer": "yes" | "no" | "unclear"}`;
}

/** The same-view question on a candidate|after composite (`sideBySide(candidate, after)`). */
export async function checkSameView(vision: VisionCaller, composite: Buffer): Promise<SymptomAnswer> {
  const r = answered(await vision.call(composite, sameViewPrompt(), { json: true, maxTokens: 160 }));
  const j = (extractJson(r.text) ?? {}) as Record<string, unknown>;
  return { answer: normalizeAnswer(j.answer), explanation: String(j.explanation ?? r.text).slice(0, 300), usage: r.usage, ms: r.ms };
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

// Deep-locate moved to the hands (hands/deep-locate.ts); re-exported for its callers here.
export { DEEP_LOCATE_CROP_PX, DEEP_LOCATE_MAX_NUDGE_PX, DEEP_LOCATE_MAX_PX, deepLocate, needsDeepLocate } from '../hands/deep-locate.js';
