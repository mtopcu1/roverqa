// Decompression bombs: a PNG whose header claims huge dimensions compresses an all-zero picture to a few hundred KB,
// but decoding it allocates width × height × 4 bytes. Control checks the header against limits before it stores the
// blob, and again before every decode (layout signature, repro PDF), so a small upload can't exhaust its memory.
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { evidenceSteps } from '@roverqa/shared';
import { PNG } from 'pngjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { imageWithinLimits, MAX_IMAGE_PIXELS, MAX_IMAGE_SIDE } from '../src/blobs.js';
import { buildReproPdf } from '../src/github/repro-pdf.js';
import { visualSignature } from '../src/map/visual.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** A valid greyscale PNG of w × h zero pixels: tiny on disk, w × h × 4 bytes once decoded. */
function bomb(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const idat = deflateSync(Buffer.alloc((w + 1) * h), { level: 9 });
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// 20000 × 20000 = 400 MP: ~1.6 GB once decoded, ~400 KB compressed.
const BIG = bomb(20000, 20000);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('image limits', () => {
  it('limits sides and pixel count; a real screenshot is well within them', () => {
    expect(imageWithinLimits({ width: 1920, height: 1080 })).toBe(true);
    expect(imageWithinLimits({ width: 3840, height: 2160 })).toBe(true);
    expect(imageWithinLimits({ width: MAX_IMAGE_SIDE + 1, height: 10 })).toBe(false);
    expect(imageWithinLimits({ width: 10, height: MAX_IMAGE_SIDE + 1 })).toBe(false);
    const side = Math.ceil(Math.sqrt(MAX_IMAGE_PIXELS + 1));
    expect(side).toBeLessThanOrEqual(MAX_IMAGE_SIDE);
    expect(imageWithinLimits({ width: side, height: side })).toBe(false);
  });

  it('visualSignature refuses an oversized PNG without decoding it', () => {
    const t0 = performance.now();
    expect(visualSignature(BIG)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(50);
    // A normal screenshot still gets a signature.
    const ok = new PNG({ width: 200, height: 120 });
    expect(visualSignature(PNG.sync.write(ok))).not.toBeNull();
  });

  it('the repro PDF skips an oversized image instead of decoding it', async () => {
    const f = fixtures().findings.find((x) => x.id === 'fnd_tb0001')!;
    const steps = evidenceSteps(f).slice(0, 2);
    const t0 = performance.now();
    const cover = { area: 'a', screen: 's', environment: null, run: 'r', date: '2026-11-20T10:00:00Z', link: null, issue: null };
    const pdf = await buildReproPdf({ finding: f, cover, steps, readImage: () => new Uint8Array(BIG) });
    expect(pdf.length).toBeGreaterThan(0);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe('blob upload', () => {
  let t: ReturnType<typeof testControl>;
  beforeEach(() => {
    t = testControl();
  });
  afterEach(() => t.close());
  const put = (data: Buffer) =>
    t.app.request(`/api/v1/agent/blobs/${sha(data)}`, {
      method: 'PUT',
      body: data,
      headers: { authorization: `Bearer ${t.agentToken}`, 'content-type': 'image/png' },
    });

  it('rejects a PNG whose header exceeds the limits, and stores nothing', async () => {
    const res = await put(BIG);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/too large/);
    expect(t.ctl.blobs.has(sha(BIG))).toBe(false);
    const wide = bomb(MAX_IMAGE_SIDE + 1, 2);
    expect((await put(wide)).status).toBe(400);
  });

  it('still stores a normal screenshot', async () => {
    const ok = PNG.sync.write(new PNG({ width: 1280, height: 800 }));
    expect((await put(ok)).status).toBeLessThan(300);
    expect(t.ctl.blobs.has(sha(ok))).toBe(true);
  });
});
