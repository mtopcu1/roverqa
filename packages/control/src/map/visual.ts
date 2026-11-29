// Visual layout signature of a screenshot (identity v3): where the page has structure, not what it shows.
//
// The text embedding sees the description, so the same page with other data (another task, another project's
// board, other comments) embeds differently. The screenshot's layout does not change with the data: the sidebar,
// header, cards and panels stay where they are. The signature is a coarse grid of edge density (mean luminance
// gradient per cell, log-scaled), so it ignores colours and themes (light and dark versions of a page have the
// same edges) and compares with a centred cosine, so contrast does not matter either.
//
// It is a supporting signal: a high similarity says "same layout"; a low one says little (a scrolled page or an
// empty state looks different). Overlays over the same page look alike, so overlay identity stays with the
// description (`overlay` name), never with the picture.
import { imageSize, imageWithinLimits } from '@roverqa/shared';
import { PNG } from 'pngjs';

/** Bump when the signature changes; stored signatures with another version are recomputed. */
export const VISUAL_VERSION = 1;

/** Grid size: fine enough to tell a list from a detail page, coarse enough to ignore text and row content. */
export const GRID_W = 48;
export const GRID_H = 30;

/** Sampling step in pixels: every 2nd pixel is plenty for a 48×30 grid and halves the decode work. */
const STEP = 2;

/** Edge-density grid of a PNG, quantised to bytes (GRID_W × GRID_H). null when the image can't be decoded. */
export function visualSignature(png: Buffer): Uint8Array | null {
  // Check the header before decoding: a small file can claim gigabytes of pixels (decompression bomb).
  const dims = imageSize(png);
  if (dims?.mime !== 'image/png' || !imageWithinLimits(dims)) return null;
  let img: PNG;
  try {
    img = PNG.sync.read(png);
  } catch {
    return null;
  }
  const { width: w, height: h, data } = img;
  if (w < GRID_W || h < GRID_H) return null;
  const luma = (x: number, y: number) => {
    const i = (y * w + x) * 4;
    return 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
  };
  const sum = new Float64Array(GRID_W * GRID_H);
  const cnt = new Float64Array(GRID_W * GRID_H);
  for (let y = 0; y < h - STEP; y += STEP) {
    const gy = Math.min(GRID_H - 1, Math.floor((y * GRID_H) / h));
    for (let x = 0; x < w - STEP; x += STEP) {
      const c = luma(x, y);
      const e = Math.abs(c - luma(x + STEP, y)) + Math.abs(c - luma(x, y + STEP));
      const k = gy * GRID_W + Math.min(GRID_W - 1, Math.floor((x * GRID_W) / w));
      sum[k]! += Math.log1p(e);
      cnt[k]!++;
    }
  }
  let max = 0;
  for (let k = 0; k < sum.length; k++) {
    sum[k] = sum[k]! / (cnt[k] || 1);
    max = Math.max(max, sum[k]!);
  }
  const out = new Uint8Array(GRID_W * GRID_H);
  if (max === 0) return out;
  for (let k = 0; k < sum.length; k++) out[k] = Math.round((sum[k]! / max) * 255);
  return out;
}

/**
 * Similarity of two signatures in [-1, 1]: centred cosine (Pearson correlation of the cells). Identical layouts
 * score 1; different pages of a typical app score below ~0.8. Blank or mismatched signatures score 0.
 */
export function visualSimilarity(a: Uint8Array, b: Uint8Array): number {
  const n = a.length;
  if (n === 0 || n !== b.length) return 0;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i]!;
    mb += b[i]!;
  }
  ma /= n;
  mb /= n;
  let s = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]! - ma;
    const y = b[i]! - mb;
    s += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : s / Math.sqrt(na * nb);
}
