// Which acts the hands time and retry, which browser action an instruction asks for, and whether a retry hit the
// element the first try hit. One rule for discovery and the replayer.
import type { Rect, SubStep } from '@roverqa/shared';

/** Browser-level actions Rover performs itself (Midscene can't): history Back and window resizing. */
export type BrowserAction = 'back' | 'resize_narrow' | 'resize_restore';

/** The browser action an instruction asks for, or null for an ordinary act. Only whole-instruction matches. */
export function browserActionOf(instruction: string): BrowserAction | null {
  const t = instruction
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/, '');
  if (
    /^(go back|navigate back|press (the )?(browser )?back( button)?|use (the )?browser back( button)?|browser back|go back in (the )?browser( history)?)$/.test(
      t,
    )
  )
    return 'back';
  const windowish = /\b(window|browser|viewport|screen)\b/.test(t);
  if (/^(resize|shrink|make|set)\b/.test(t) && windowish && /\b(mobile|phone|narrow|small)\b/.test(t)) return 'resize_narrow';
  if (/^(restore|reset)\b/.test(t) && windowish) return 'resize_restore';
  return null;
}

/** Device actions that send no input to the page: no reaction to watch, no input of the act. */
export const NOT_INPUT = new Set(['Sleep', 'Finished', 'Assert']);

/** Instructions that legitimately change nothing visible (pressing Escape on a plain screen, a hover, a wait). */
export function mayBeInvisible(instruction: string): boolean {
  return /^\s*(?:press\s+(?:escape|esc|tab|shift)\b|hover\b|move the (?:mouse|pointer)\b|wait\b|scroll\b)/i.test(instruction);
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

const promptKey = (p: string | null | undefined) => (p ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Did two pointer sub-steps hit the same element? Where both were located, one's centre lies on the other's rect (the
 * same description on two rows is two elements); otherwise the same description.
 */
export function sameTarget(a: SubStep, b: SubStep): boolean {
  if (a.rect && b.rect) return centreIn(b.rect, a.rect, 4) || centreIn(a.rect, b.rect, 4);
  return !!a.locate_prompt && promptKey(a.locate_prompt) === promptKey(b.locate_prompt);
}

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
