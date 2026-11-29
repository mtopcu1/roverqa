// The repro PDF builder and the image-header check it needs run in a browser: no Node `Buffer`, image bytes as
// Uint8Array. The dashboard's fixture mode builds the same file control serves.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ImageRef } from '../src/common.js';
import type { EvidenceStep } from '../src/evidence-steps.js';
import { imageSize, safeToDecode } from '../src/image-size.js';
import { buildReproPdf, reproPdfPageCount } from '../src/repro-pdf.js';

const blobs = fileURLToPath(new URL('../fixtures/blobs/', import.meta.url));
const name = readdirSync(blobs).find((f) => f.endsWith('.png'))!;
const png = new Uint8Array(readFileSync(`${blobs}${name}`));
const sha = name.replace('.png', '');

let saved: unknown;
beforeEach(() => {
  saved = (globalThis as { Buffer?: unknown }).Buffer;
  (globalThis as { Buffer?: unknown }).Buffer = undefined;
});
afterEach(() => {
  (globalThis as { Buffer?: unknown }).Buffer = saved;
});

describe('without Buffer', () => {
  it('reads PNG and JPEG headers from a Uint8Array', () => {
    expect(imageSize(png)).toMatchObject({ mime: 'image/png' });
    expect(imageSize(png)!.width).toBeGreaterThan(0);
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, 0x02, 0xd0, 0x05, 0x00, 3, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(imageSize(jpeg)).toEqual({ mime: 'image/jpeg', width: 1280, height: 720 });
    expect(imageSize(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(safeToDecode(png)).toBe(true);
  });

  it('builds the repro PDF with a screenshot', async () => {
    const image: ImageRef = { sha256: sha, mime: 'image/png', width: 1, height: 1, masked: false };
    const steps: EvidenceStep[] = [
      { n: 1, action: 'Open the board', expected: null, actual: null, image, before: null, attempt: null, symptom: false },
    ];
    const pdf = await buildReproPdf({
      finding: { id: 'fnd_x', title: 'A title', severity: 'S3', status: 'confirmed' },
      cover: { area: null, screen: null, environment: null, run: null, date: '2026-01-01T00:00:00Z', link: null, issue: null },
      steps,
      readImage: (s) => (s === sha ? png : null),
    });
    expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe('%PDF-');
    expect(reproPdfPageCount(steps)).toBe(2);
  });
});
