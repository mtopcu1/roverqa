// Act-outcome check (spec §22): after every act, did the intended effect happen? Midscene's own "ok" is never
// trusted alone. A pixel diff decides first; when the expected screen or state is known (a route edge, an element
// whose outcome memory knows), a one-question vision check on the after-shot (or a crop) settles disagreements.
import type { ActVerification, Rect, ResponseTiming, SubStep } from '@roverqa/shared';
import { checkSymptom } from '../vision/checks.js';
import type { VisionCaller } from '../vision/client.js';

export type Expectation =
  /** The act should lead to this known screen (route edge, or an element known as an exit). */
  | { kind: 'screen'; screenId: string; name: string }
  /** The act should change the current screen in place (an element known as a local action). */
  | { kind: 'local'; what: string };

export interface VerifyInput {
  instruction: string;
  outcome: ActVerification['outcome'];
  retried: boolean;
  expect: Expectation | null;
  /** Identification of the after-shot. */
  afterScreenId: string | null;
  afterPng: Buffer;
  /** Box of what changed (pixel diff), for cropping the local check. */
  changedBox: Rect | null;
}

export interface VerifyResult {
  verification: ActVerification;
  vision: { usage: { input: number; output: number }; ms: number } | null;
}

/** Instructions that legitimately change nothing visible (pressing Escape on a plain screen, a hover, a wait). */
export function mayBeInvisible(instruction: string): boolean {
  return /^\s*(?:press\s+(?:escape|esc|tab|shift)\b|hover\b|move the (?:mouse|pointer)\b|wait\b|scroll\b)/i.test(instruction);
}

export async function verifyAct(vision: VisionCaller | null, v: VerifyInput): Promise<VerifyResult> {
  const base = { outcome: v.outcome, retried: v.retried };
  if (v.outcome === 'inert') {
    if (mayBeInvisible(v.instruction)) {
      return {
        verification: { ...base, verified: null, method: 'pixel', note: 'nothing visible changed (may be expected for this action)' },
        vision: null,
      };
    }
    return {
      verification: {
        ...base,
        verified: false,
        method: 'pixel',
        note: v.retried ? 'nothing visible changed, also not after a retry with precise locate' : 'nothing visible changed',
      },
      vision: null,
    };
  }
  const e = v.expect;
  if (!e) return { verification: { ...base, verified: true, method: 'pixel', note: null }, vision: null };

  if (e.kind === 'screen') {
    if (v.afterScreenId && v.afterScreenId === e.screenId) {
      return { verification: { ...base, verified: true, method: 'pixel', note: `reached ${e.name}` }, vision: null };
    }
    if (!vision)
      return { verification: { ...base, verified: null, method: 'none', note: `expected ${e.name}; not identified` }, vision: null };
    const a = await checkSymptom(vision, v.afterPng, `Is this the "${e.name}" screen of the app?`);
    const ok = a.answer === 'yes';
    return {
      verification: {
        ...base,
        verified: a.answer === 'unclear' ? null : ok,
        method: 'vision',
        note: ok ? `reached ${e.name} (vision check)` : `expected ${e.name}: ${a.explanation}`,
      },
      vision: { usage: a.usage, ms: a.ms },
    };
  }

  // Expected a change in place.
  if (v.outcome === 'local') return { verification: { ...base, verified: true, method: 'pixel', note: null }, vision: null };
  if (!vision)
    return {
      verification: { ...base, verified: null, method: 'none', note: 'expected a change in place, got another screen' },
      vision: null,
    };
  const a = await checkSymptom(
    vision,
    v.afterPng,
    `Does the screen show the result of this action: "${v.instruction}" (${e.what})?`,
    v.changedBox,
  );
  return {
    verification: {
      ...base,
      verified: a.answer === 'unclear' ? null : a.answer === 'yes',
      method: 'vision',
      note: a.explanation,
    },
    vision: { usage: a.usage, ms: a.ms },
  };
}

const waited = (graceMs: number) => (graceMs > 0 ? ` for ${graceMs} ms` : '');

/**
 * Note on an act whose first click changed nothing for the whole grace period and whose second click on the SAME
 * element worked (see `secondClickTarget`). A screen that is only slow changes within the grace period and never
 * gets here.
 */
export function secondClickNote(graceMs: number): string {
  return (
    `second click: the first click on this element changed nothing${waited(graceMs)}; a second click on the SAME ` +
    'element worked. The app ignores the first click: report_suspect it, with a symptom_check about the screen ' +
    'after the first click (e.g. "Is the dialog still closed?"; the gate checks the screen at the end of the wait).'
  );
}

/** Note on an act where neither the first click (for the grace period) nor a second click on the same element did anything. */
export function noReactionNote(graceMs: number): string {
  return (
    `no reaction: nothing changed${waited(graceMs)} after the click, and a second click on the SAME element changed ` +
    'nothing either. If this element should do something (a button, a link, a control), report_suspect it as an ' +
    'element that does not react, with a symptom_check about the unchanged screen (e.g. "Is the dialog still ' +
    'closed?"). If it only looks clickable, move on.'
  );
}

/** Note on an act whose screen changed only during the grace period. */
export function responseNote(r: Pick<ResponseTiming, 'response_ms' | 'slow_response_ms'>): string {
  const ms = r.response_ms ?? 0;
  return ms > r.slow_response_ms
    ? `slow response: the screen changed ${ms} ms after the action (limit ${r.slow_response_ms} ms). Rover records a ` +
        'Slow response finding itself; do not report it.'
    : `the screen changed ${ms} ms after the action.`;
}

/** The element the last finished pointer action of these sub-steps hit. */
function lastTapRect(substeps: readonly SubStep[]): Rect | null {
  for (let i = substeps.length - 1; i >= 0; i--) {
    const s = substeps[i]!;
    if (s.kind === 'action' && s.status === 'finished' && s.rect) return s.rect;
  }
  return null;
}

const centreIn = (a: Rect, b: Rect, pad: number) => {
  const x = a.left + a.width / 2;
  const y = a.top + a.height / 2;
  return x >= b.left - pad && x <= b.left + b.width + pad && y >= b.top - pad && y <= b.top + b.height + pad;
};

/**
 * Did the deep-locate retry hit the same element as the first try? Then a first try with no visible effect was a real
 * click the app ignored (a "needs two clicks" bug), not a missed small target (R1's false positives), whose retry
 * lands somewhere else.
 */
export function secondClickTarget(firstTry: readonly SubStep[], retry: readonly SubStep[]): boolean {
  const a = lastTapRect(firstTry);
  const b = lastTapRect(retry);
  return !!a && !!b && (centreIn(b, a, 4) || centreIn(a, b, 4));
}
