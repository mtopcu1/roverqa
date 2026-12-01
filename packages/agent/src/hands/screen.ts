// One "same screen" rule for discovery and the replay (docs/reference/exploration.md#hands).
import { hammingDistance, perceptualHash } from '../image/png.js';

/**
 * Two screenshots up to this dHash distance (Hamming, 64-bit) show the same screen; further apart, another one.
 * Discovery's navigation check (observer) and exit check (explore/diff) and the replay's screen checks all use it.
 */
export const SAME_SCREEN_PHASH_DISTANCE = 12;

/** Does this screenshot show the screen with this dHash? */
export function sameScreen(png: Buffer, phash: string): boolean {
  return hammingDistance(perceptualHash(png), phash) <= SAME_SCREEN_PHASH_DISTANCE;
}
