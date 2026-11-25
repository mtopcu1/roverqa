// Image helpers: hashing, perceptual hash, crops. Pure JS (pngjs), so they run anywhere the agent runs.
import { createHash } from 'node:crypto';
import type { ImageRef, Rect } from '@roverqa/shared';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

export interface DecodedImage {
  width: number;
  height: number;
  /** RGBA, row-major. */
  data: Buffer;
}

export function decodePng(buf: Buffer): DecodedImage {
  const png = PNG.sync.read(buf);
  return { width: png.width, height: png.height, data: png.data };
}

export function encodePng(img: DecodedImage): Buffer {
  const png = new PNG({ width: img.width, height: img.height });
  img.data.copy(png.data);
  return PNG.sync.write(png);
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Content-addressed reference for a PNG (decision D9). */
export function imageRefFor(png: Buffer, extra: Partial<Pick<ImageRef, 'crop_of' | 'masked'>> = {}): ImageRef {
  const { width, height } = pngSize(png);
  return {
    sha256: sha256Hex(png),
    mime: 'image/png',
    width,
    height,
    masked: extra.masked ?? false,
    ...(extra.crop_of ? { crop_of: extra.crop_of } : {}),
  };
}

const isPng = (b: Buffer) => b.length > 8 && b.readUInt32BE(0) === 0x89504e47;
const isJpeg = (b: Buffer) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8;

/** Normalise any screenshot Midscene hands us (it captures JPEG) to PNG, so every stored image is lossless PNG. */
export function toPng(buf: Buffer): Buffer {
  if (isPng(buf)) return buf;
  if (isJpeg(buf)) {
    const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
    return encodePng({ width: img.width, height: img.height, data: Buffer.from(img.data) });
  }
  throw new Error('unsupported image format (expected PNG or JPEG)');
}

/** Width and height from the IHDR chunk, without decoding the pixels. */
export function pngSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24 || png.readUInt32BE(12) !== 0x49484452) throw new Error('not a PNG');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Grayscale value (0-255) of one pixel. */
function luma(img: DecodedImage, x: number, y: number): number {
  const i = (y * img.width + x) * 4;
  return 0.299 * img.data[i]! + 0.587 * img.data[i + 1]! + 0.114 * img.data[i + 2]!;
}

/** Area-average downscale to w×h grayscale. */
function grayThumb(img: DecodedImage, w: number, h: number): number[] {
  const out: number[] = [];
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * img.height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * img.height) / h));
    for (let tx = 0; tx < w; tx++) {
      const x0 = Math.floor((tx * img.width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * img.width) / w));
      let sum = 0;
      let n = 0;
      // Sample at most ~16×16 points per cell: enough for a hash, fast on 1080p.
      const sy = Math.max(1, Math.floor((y1 - y0) / 16));
      const sx = Math.max(1, Math.floor((x1 - x0) / 16));
      for (let y = y0; y < y1; y += sy) {
        for (let x = x0; x < x1; x += sx) {
          sum += luma(img, x, y);
          n++;
        }
      }
      out.push(sum / n);
    }
  }
  return out;
}

/**
 * 64-bit difference hash (dHash) as 16 hex chars: each bit says whether a cell is brighter than its right
 * neighbour on a 9×8 grayscale thumbnail. Robust to tiny rendering noise, sensitive to layout changes.
 */
export function perceptualHash(png: Buffer | DecodedImage): string {
  const img = Buffer.isBuffer(png) ? decodePng(png) : png;
  const t = grayThumb(img, 9, 8);
  let hex = '';
  for (let row = 0; row < 8; row++) {
    let byte = 0;
    for (let col = 0; col < 8; col++) {
      const left = t[row * 9 + col]!;
      const right = t[row * 9 + col + 1]!;
      byte = (byte << 1) | (left > right ? 1 : 0);
    }
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Hamming distance between two 16-hex-char hashes (0-64). */
export function hammingDistance(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < 16; i += 2) {
    let x = Number.parseInt(a.slice(i, i + 2), 16) ^ Number.parseInt(b.slice(i, i + 2), 16);
    while (x) {
      d += x & 1;
      x >>= 1;
    }
  }
  return d;
}

/** Clamp a rect, grown by `pad` px on each side, to the image bounds. */
export function padRect(rect: Rect, pad: number, bounds: { width: number; height: number }): Rect {
  const left = Math.max(0, Math.floor(rect.left - pad));
  const top = Math.max(0, Math.floor(rect.top - pad));
  const right = Math.min(bounds.width, Math.ceil(rect.left + rect.width + pad));
  const bottom = Math.min(bounds.height, Math.ceil(rect.top + rect.height + pad));
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/**
 * Crop a PNG to `rect` (+ `pad` px context). Used for symptom checks, dialog descriptions and deep-locate
 * (vision cost rule 3). Returns the crop and the rect actually used (clamped to the image).
 */
export function cropPng(png: Buffer, rect: Rect, pad = 0): { png: Buffer; rect: Rect } {
  const img = decodePng(png);
  const r = padRect(rect, pad, img);
  const out = Buffer.alloc(r.width * r.height * 4);
  for (let y = 0; y < r.height; y++) {
    const src = ((r.top + y) * img.width + r.left) * 4;
    img.data.copy(out, y * r.width * 4, src, src + r.width * 4);
  }
  return { png: encodePng({ width: r.width, height: r.height, data: out }), rect: r };
}

/**
 * Two screenshots in one image, side by side with a dark bar between them: image 1 (left) and image 2 (right). For
 * change symptoms, which compare the screen before and after the trigger in one vision question.
 */
export function sideBySide(left: Buffer, right: Buffer, gap = 16): Buffer {
  const a = decodePng(left);
  const b = decodePng(right);
  const width = a.width + gap + b.width;
  const height = Math.max(a.height, b.height);
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = 40;
    data[i * 4 + 1] = 40;
    data[i * 4 + 2] = 40;
    data[i * 4 + 3] = 255;
  }
  for (const [img, x0] of [
    [a, 0],
    [b, a.width + gap],
  ] as const) {
    for (let y = 0; y < img.height; y++) img.data.copy(data, (y * width + x0) * 4, y * img.width * 4, (y + 1) * img.width * 4);
  }
  return encodePng({ width, height, data });
}

/** A square crop of `size` px centred on a point, clamped to the image. */
export function rectAround(center: [number, number], size: number, bounds: { width: number; height: number }): Rect {
  const w = Math.min(size, bounds.width);
  const h = Math.min(size, bounds.height);
  const left = Math.min(Math.max(0, Math.round(center[0] - w / 2)), bounds.width - w);
  const top = Math.min(Math.max(0, Math.round(center[1] - h / 2)), bounds.height - h);
  return { left, top, width: w, height: h };
}

/** Solid-colour test/placeholder PNG with optional filled rectangles. */
export function solidPng(
  width: number,
  height: number,
  rgb: [number, number, number],
  boxes: { rect: Rect; rgb: [number, number, number] }[] = [],
): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  for (const b of boxes) {
    for (let y = b.rect.top; y < Math.min(height, b.rect.top + b.rect.height); y++) {
      for (let x = b.rect.left; x < Math.min(width, b.rect.left + b.rect.width); x++) {
        const i = (y * width + x) * 4;
        data[i] = b.rgb[0];
        data[i + 1] = b.rgb[1];
        data[i + 2] = b.rgb[2];
      }
    }
  }
  return encodePng({ width, height, data });
}
