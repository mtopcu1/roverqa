// Describe reuse (Round A): a screenshot that is pixel-for-pixel the same as one described moments ago gets that
// description instead of a new vision call. Only observe() uses this; act-checks, the suspect gate and repro
// symptom checks always look at the real screenshot.
import { type DecodedImage, decodePng } from '../image/png.js';

/**
 * True when both images have the same size and at most `maxChanged` pixels differ in any RGB channel at all
 * (no noise tolerance: a pale text change still counts). Stops early once the budget is exceeded.
 */
export function sameScreenshot(a: DecodedImage, b: DecodedImage, maxChanged: number): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  if (a.data.equals(b.data)) return true;
  let changed = 0;
  const n = a.width * a.height * 4;
  for (let i = 0; i < n; i += 4) {
    if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2]) {
      if (++changed > maxChanged) return false;
    }
  }
  return true;
}

/** Most recent first, at most `size` entries. */
export class RecentShots<T> {
  private readonly items: { img: DecodedImage; value: T }[] = [];
  constructor(private size: number) {}

  /** The newest entry whose screenshot matches, with its age (0 = the most recent). */
  find(png: Buffer | DecodedImage, maxChanged: number): { value: T; age: number } | null {
    if (!this.items.length) return null;
    const img = Buffer.isBuffer(png) ? decodePng(png) : png;
    for (let i = 0; i < this.items.length; i++) {
      if (sameScreenshot(this.items[i]!.img, img, maxChanged)) return { value: this.items[i]!.value, age: i };
    }
    return null;
  }

  add(png: Buffer | DecodedImage, value: T): void {
    this.items.unshift({ img: Buffer.isBuffer(png) ? decodePng(png) : png, value });
    this.items.length = Math.min(this.items.length, this.size);
  }

  /** Move an entry to the front (it was just seen again). */
  touch(value: T, update: (v: T) => T): void {
    const i = this.items.findIndex((x) => x.value === value);
    if (i < 0) return;
    const [hit] = this.items.splice(i, 1);
    this.items.unshift({ img: hit!.img, value: update(hit!.value) });
  }

  clear(): void {
    this.items.length = 0;
  }
}
