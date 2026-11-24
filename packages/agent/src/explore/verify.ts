// Act-outcome check (spec §22): after every act, did the intended effect happen? Midscene's own "ok" is never
// trusted alone. A pixel diff decides first; when the expected screen or state is known (a route edge, an element
// whose outcome memory knows), a one-question vision check on the after-shot (or a crop) settles disagreements.
import type { ActVerification, Rect } from '@roverqa/shared';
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
