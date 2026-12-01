// Deep-locate (SPEC §20 decisions): a second, cropped locate pass for small targets, so a click lands on the element and
// not next to it. Part of the hands: discovery's Midscene acts use it (hands/browser.ts).
import type { Rect } from '@roverqa/shared';
import { cropPng, pngSize, rectAround } from '../image/png.js';
import { extractJson, type VisionCaller } from '../vision/client.js';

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
