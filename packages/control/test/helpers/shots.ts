// Synthetic screenshots for the matcher's layout signal: pages built from boxes and text lines.
import { PNG } from 'pngjs';

type Box = [x: number, y: number, w: number, h: number];
export interface Page {
  boxes: Box[];
  /** Text-like stripes inside boxes: [x, y, w] lines 2 px high. */
  lines: [number, number, number][];
}

/** A 320×200 "screenshot": background, bordered boxes (panels, cards) and text lines; `dark` swaps the palette. */
export function shot(page: Page, dark = false): Buffer {
  const W = 320;
  const H = 200;
  const png = new PNG({ width: W, height: H });
  const bg = dark ? 20 : 245;
  const panel = dark ? 40 : 255;
  const border = dark ? 90 : 200;
  const ink = dark ? 220 : 30;
  const set = (x: number, y: number, v: number) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (y * W + x) * 4;
    png.data[i] = v;
    png.data[i + 1] = v;
    png.data[i + 2] = v;
    png.data[i + 3] = 255;
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, bg);
  for (const [bx, by, bw, bh] of page.boxes) {
    for (let y = by; y < by + bh; y++)
      for (let x = bx; x < bx + bw; x++) set(x, y, x === bx || y === by || x === bx + bw - 1 || y === by + bh - 1 ? border : panel);
  }
  for (const [lx, ly, lw] of page.lines) for (let y = ly; y < ly + 2; y++) for (let x = lx; x < lx + lw; x++) set(x, y, ink);
  return PNG.sync.write(png);
}

const chrome: Box[] = [
  [0, 0, 320, 20], // top bar
  [0, 20, 60, 180], // sidebar
];
const navLines: [number, number, number][] = [
  [8, 30, 30],
  [8, 42, 34],
  [8, 54, 28],
  [8, 66, 36],
];
/** A detail page: main card + side panel; `lines` = the record's description and comments. */
export const detail = (comments: number, titleLen: number): Page => ({
  boxes: [...chrome, [70, 40, 160, 40 + comments * 12], [240, 40, 72, 70]],
  lines: [
    ...navLines,
    [70, 28, titleLen],
    ...Array.from({ length: 3 + comments }, (_, i) => [76, 48 + i * 10, 90 + ((i * 37) % 50)] as [number, number, number]),
    ...Array.from({ length: 5 }, (_, i) => [246, 48 + i * 12, 50] as [number, number, number]),
  ],
});
/** A list page: a table of rows across the main area. */
export const list = (rows: number): Page => ({
  boxes: [...chrome, [70, 30, 240, 14], ...Array.from({ length: rows }, (_, i) => [70, 46 + i * 14, 240, 14] as Box)],
  lines: [...navLines, ...Array.from({ length: rows }, (_, i) => [76, 52 + i * 14, 120] as [number, number, number])],
});
