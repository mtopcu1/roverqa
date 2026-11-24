// A tiny PNG for the vision locate probe (no image library in control): a light page with one green button.
import { crc32, deflateSync } from 'node:zlib';

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

export const PROBE_SIZE = { width: 640, height: 360 };
/** Where the probe's button is, for checking the locate answer. */
export const PROBE_BUTTON = { left: 420, top: 240, width: 140, height: 48 };

export function probePng(): Buffer {
  const { width, height } = PROBE_SIZE;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const b = PROBE_BUTTON;
      const inButton = x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height;
      const header = y < 40;
      const rgb = inButton ? [34, 160, 90] : header ? [40, 60, 120] : [245, 245, 245];
      raw.set(rgb, row + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
