// Cheap pixel diff (no vision call) between two screenshots: classifies what an action did (spec §21.3) and backs
// the act-outcome check (spec §22). Pure JS on decoded RGBA; ~10 ms for a 1280×720 pair.
import type { Rect } from '@roverqa/shared';
import { SAME_SCREEN_PHASH_DISTANCE } from '../hands/screen.js';
import { type DecodedImage, decodePng, hammingDistance, padRect, perceptualHash } from '../image/png.js';

/** A pixel counts as changed when any channel moved more than this (absorbs anti-aliasing and JPEG-ish noise). */
export const CHANNEL_DELTA = 24;
/**
 * Fewer changed pixels than this is noise. An absolute count, not a share: a ticked checkbox or six typed letters
 * change only ~0.02 % of a 1280×720 screenshot, and they are real effects (live check, W2).
 */
export const INERT_MAX_PIXELS = 24;
/** A change box this thin (px) is a caret or a 1-px line: noise. */
export const INERT_MAX_THIN_PX = 3;
/** Share of changed pixels at or above which the screen counts as replaced. */
export const EXIT_MIN_SHARE = 0.45;

export interface PixelDiff {
  /** Share of pixels that changed, 0-1. */
  share: number;
  changedPixels: number;
  /** Bounding box of all changed pixels, or null when nothing changed. */
  box: Rect | null;
  /** dHash distance between the two images (0-64). */
  phashDistance: number;
  /** The images have different sizes (viewport change): treated as fully changed. */
  sizeMismatch: boolean;
}

export type ChangeClass = 'none' | 'local' | 'major';

function asImage(x: Buffer | DecodedImage): DecodedImage {
  return Buffer.isBuffer(x) ? decodePng(x) : x;
}

/** Pixel diff, optionally limited to a region (e.g. around a hovered element). */
export function pixelDiff(before: Buffer | DecodedImage, after: Buffer | DecodedImage, region?: Rect | null): PixelDiff {
  const a = asImage(before);
  const b = asImage(after);
  const phashDistance = hammingDistance(perceptualHash(a), perceptualHash(b));
  if (a.width !== b.width || a.height !== b.height) {
    return {
      share: 1,
      changedPixels: b.width * b.height,
      box: { left: 0, top: 0, width: b.width, height: b.height },
      phashDistance,
      sizeMismatch: true,
    };
  }
  const r = region ? padRect(region, 0, a) : { left: 0, top: 0, width: a.width, height: a.height };
  let changed = 0;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  for (let y = r.top; y < r.top + r.height; y++) {
    let i = (y * a.width + r.left) * 4;
    for (let x = r.left; x < r.left + r.width; x++, i += 4) {
      if (
        Math.abs(a.data[i]! - b.data[i]!) > CHANNEL_DELTA ||
        Math.abs(a.data[i + 1]! - b.data[i + 1]!) > CHANNEL_DELTA ||
        Math.abs(a.data[i + 2]! - b.data[i + 2]!) > CHANNEL_DELTA
      ) {
        changed++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const total = r.width * r.height;
  return {
    share: total ? changed / total : 0,
    changedPixels: changed,
    box: changed ? { left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
    phashDistance,
    sizeMismatch: false,
  };
}

/** none = nothing visible happened; local = changed in place; major = the screen was (probably) replaced. */
export function classifyChange(d: PixelDiff): ChangeClass {
  if (d.sizeMismatch) return 'major';
  if (!d.box || d.changedPixels < INERT_MAX_PIXELS || d.box.width <= INERT_MAX_THIN_PX || d.box.height <= INERT_MAX_THIN_PX) {
    return 'none';
  }
  // Not the same screen any more (one rule with the replay), or most of it repainted: replaced, even before identification.
  if (d.phashDistance > SAME_SCREEN_PHASH_DISTANCE || d.share >= EXIT_MIN_SHARE) return 'major';
  return 'local';
}

/**
 * Outcome of an action (spec §21.3): exit = another screen, local = changed in place, inert = nothing changed.
 * Identification wins over pixels when it is known: a different screen (or a new overlay) is an exit even when few
 * pixels changed, and the same screen with a major repaint (a re-sorted table) stays local.
 */
export function actionOutcome(
  change: ChangeClass,
  identity: { beforeKey: string | null; afterKey: string | null; beforeScreen: string | null; afterScreen: string | null } | null,
): 'exit' | 'local' | 'inert' {
  if (change === 'none') return 'inert';
  if (identity) {
    if (identity.beforeScreen && identity.afterScreen) return identity.beforeScreen === identity.afterScreen ? 'local' : 'exit';
    if (identity.beforeKey && identity.afterKey) return identity.beforeKey === identity.afterKey ? 'local' : 'exit';
  }
  return change === 'major' ? 'exit' : 'local';
}
