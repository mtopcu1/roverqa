// Image headers without decoding: width, height and type of a PNG, JPEG or WebP, and the limits a decode must stay
// under (decompression bombs). Bytes come in as Uint8Array, so this runs in a browser as well as in control.

/**
 * Largest image control stores or decodes. A screenshot is a viewport (1920 × 1080 at scale 2 is 8.3 MP); a decoded
 * image costs width × height × 4 bytes, so a tiny compressed file with a huge header would otherwise take gigabytes.
 */
export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 40_000_000;

export function imageWithinLimits(d: { width: number; height: number }): boolean {
  return d.width <= MAX_IMAGE_SIDE && d.height <= MAX_IMAGE_SIDE && d.width * d.height <= MAX_IMAGE_PIXELS;
}

/** Header dimensions of a PNG or JPEG that is safe to decode; false when the header is missing or over the limits. */
export function safeToDecode(b: Uint8Array): boolean {
  const d = imageSize(b);
  return !!d && d.mime !== 'image/webp' && imageWithinLimits(d);
}

/** Width/height from PNG, JPEG or WebP headers; null for anything else. */
export function imageSize(b: Uint8Array): { mime: string; width: number; height: number } | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 24 && v.getUint32(0) === 0x89504e47 && ascii(12, 16) === 'IHDR')
    return { mime: 'image/png', width: v.getUint32(16), height: v.getUint32(20) };
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = v.getUint8(i + 1);
      const len = v.getUint16(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: 'image/jpeg', height: v.getUint16(i + 5), width: v.getUint16(i + 7) };
      }
      i += 2 + len;
    }
    return null;
  }
  if (b.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    const chunk = ascii(12, 16);
    const u24 = (at: number) => v.getUint8(at) | (v.getUint8(at + 1) << 8) | (v.getUint8(at + 2) << 16);
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + u24(24), height: 1 + u24(27) };
    if (chunk === 'VP8L') {
      const bits = v.getUint32(21, true);
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8 ') return { mime: 'image/webp', width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff };
  }
  return null;
}
