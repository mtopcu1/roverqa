// Blur rectangles of a screenshot so typed credentials can't be read back (spec §10). The blur only samples pixels
// inside each rect, then flattens what is left, so no character shape or length survives.
import type { Rect } from '@roverqa/shared';
import { type DecodedImage, decodePng, encodePng, padRect } from '../image/png.js';

/** Grow every rect by this many px so caret, focus ring and anti-aliased glyph edges are covered too. */
export const MASK_PADDING_PX = 4;

function boxBlurPass(img: DecodedImage, r: Rect, radius: number, horizontal: boolean): void {
  const { data, width } = img;
  const len = horizontal ? r.width : r.height;
  const lines = horizontal ? r.height : r.width;
  const buf = new Float64Array(len * 3);
  for (let line = 0; line < lines; line++) {
    const at = (i: number) => (horizontal ? ((r.top + line) * width + r.left + i) * 4 : ((r.top + i) * width + r.left + line) * 4);
    for (let i = 0; i < len; i++) {
      const p = at(i);
      buf[i * 3] = data[p]!;
      buf[i * 3 + 1] = data[p + 1]!;
      buf[i * 3 + 2] = data[p + 2]!;
    }
    for (let i = 0; i < len; i++) {
      const a = Math.max(0, i - radius);
      const b = Math.min(len - 1, i + radius);
      let s0 = 0;
      let s1 = 0;
      let s2 = 0;
      for (let k = a; k <= b; k++) {
        s0 += buf[k * 3]!;
        s1 += buf[k * 3 + 1]!;
        s2 += buf[k * 3 + 2]!;
      }
      const n = b - a + 1;
      const p = at(i);
      data[p] = Math.round(s0 / n);
      data[p + 1] = Math.round(s1 / n);
      data[p + 2] = Math.round(s2 / n);
    }
  }
}

/** Blur in place: three box passes each way (≈ Gaussian). Returns the padded rects actually blurred. */
export function blurRectsInPlace(img: DecodedImage, rects: Rect[], pad = MASK_PADDING_PX): Rect[] {
  const used: Rect[] = [];
  for (const raw of rects) {
    if (raw.width <= 0 || raw.height <= 0) continue;
    const r = padRect(raw, pad, img);
    if (r.left >= img.width || r.top >= img.height) continue;
    // Radius of half the rect per direction: the field ends up a soft wash of its own colours, so neither the
    // characters nor the length of the typed value can be read back.
    for (let pass = 0; pass < 3; pass++) {
      boxBlurPass(img, r, Math.max(8, Math.ceil(r.width / 2)), true);
      boxBlurPass(img, r, Math.max(8, Math.ceil(r.height / 2)), false);
    }
    used.push(r);
  }
  return used;
}

/** Blur `rects` in a PNG. Returns the input unchanged when there is nothing to blur. */
export function blurRects(png: Buffer, rects: Rect[], pad = MASK_PADDING_PX): { png: Buffer; rects: Rect[] } {
  if (rects.length === 0) return { png, rects: [] };
  const img = decodePng(png);
  const used = blurRectsInPlace(img, rects, pad);
  return used.length === 0 ? { png, rects: [] } : { png: encodePng(img), rects: used };
}
