// Placeholder screenshots for fixtures: flat rectangles plus block-letter labels (3x5 bitmap font). No real UI.
import { PNG } from 'pngjs';

type RGB = readonly [number, number, number];

const FONT: Record<string, string> = {
  A: '010101111101101',
  B: '110101110101110',
  C: '011100100100011',
  D: '110101101101110',
  E: '111100110100111',
  F: '111100110100100',
  G: '011100101101011',
  H: '101101111101101',
  I: '111010010010111',
  J: '001001001101010',
  K: '101101110101101',
  L: '100100100100111',
  M: '101111111101101',
  N: '110101101101101',
  O: '010101101101010',
  P: '110101110100100',
  Q: '010101101110011',
  R: '110101110101101',
  S: '011100010001110',
  T: '111010010010010',
  U: '101101101101111',
  V: '101101101101010',
  W: '101101111111101',
  X: '101101010101101',
  Y: '101101010010010',
  Z: '111001010100111',
  '0': '111101101101111',
  '1': '010110010010111',
  '2': '110001010100111',
  '3': '110001010001110',
  '4': '101101111001001',
  '5': '111100110001110',
  '6': '011100111101111',
  '7': '111001010010010',
  '8': '111101111101111',
  '9': '111101111001110',
  ' ': '000000000000000',
  '-': '000000111000000',
  '.': '000000000000010',
  ':': '000010000010000',
  '/': '001001010100100',
  '{': '011010110010011',
  '}': '110010011010110',
  '>': '100010001010100',
  '+': '000010111010000',
  '?': '110001010000010',
  '!': '010010010000010',
  '(': '010100100100010',
  ')': '010001001001010',
  '#': '101111101111101',
  ',': '000000000010100',
  "'": '010010000000000',
  _: '000000000000111',
};

export class Canvas {
  readonly png: PNG;
  constructor(
    readonly width: number,
    readonly height: number,
    bg: RGB,
  ) {
    this.png = new PNG({ width, height });
    this.rect(0, 0, width, height, bg);
  }

  rect(x: number, y: number, w: number, h: number, c: RGB, alpha = 1): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    const d = this.png.data;
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * this.width + xx) * 4;
        d[i] = Math.round((d[i] ?? 0) * (1 - alpha) + c[0] * alpha);
        d[i + 1] = Math.round((d[i + 1] ?? 0) * (1 - alpha) + c[1] * alpha);
        d[i + 2] = Math.round((d[i + 2] ?? 0) * (1 - alpha) + c[2] * alpha);
        d[i + 3] = 255;
      }
    }
  }

  outline(x: number, y: number, w: number, h: number, c: RGB, t = 2): void {
    this.rect(x, y, w, t, c);
    this.rect(x, y + h - t, w, t, c);
    this.rect(x, y, t, h, c);
    this.rect(x + w - t, y, t, h, c);
  }

  /** Draw text with the 3x5 font; `scale` = pixel size of one font dot. Returns the text width. */
  text(x: number, y: number, s: string, c: RGB, scale = 3): number {
    let cx = x;
    for (const ch of s.toUpperCase()) {
      const g = FONT[ch] ?? FONT['?'] ?? '';
      for (let r = 0; r < 5; r++) {
        for (let col = 0; col < 3; col++) {
          if (g[r * 3 + col] === '1') this.rect(cx + col * scale, y + r * scale, scale, scale, c);
        }
      }
      cx += 4 * scale;
    }
    return cx - x;
  }

  toBuffer(): Buffer {
    return PNG.sync.write(this.png, { deflateLevel: 9, colorType: 2 });
  }

  /** Copy a region into a new canvas (for finding crops). */
  crop(x: number, y: number, w: number, h: number): Canvas {
    const out = new Canvas(w, h, [0, 0, 0]);
    PNG.bitblt(this.png, out.png, x, y, w, h, 0, 0);
    return out;
  }
}

export const C = {
  bg: [244, 245, 248] as RGB,
  header: [38, 50, 72] as RGB,
  sidebar: [226, 230, 238] as RGB,
  navSel: [92, 124, 250] as RGB,
  panel: [255, 255, 255] as RGB,
  line: [200, 205, 215] as RGB,
  text: [40, 44, 52] as RGB,
  muted: [130, 136, 150] as RGB,
  white: [255, 255, 255] as RGB,
  accent: [92, 124, 250] as RGB,
  danger: [214, 69, 65] as RGB,
  dim: [20, 24, 32] as RGB,
  warn: [250, 200, 80] as RGB,
};
