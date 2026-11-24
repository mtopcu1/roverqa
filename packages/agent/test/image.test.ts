import { ImageRef } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { cropPng, decodePng, hammingDistance, imageRefFor, padRect, perceptualHash, rectAround, solidPng } from '../src/image/png.js';
import { SCREENS } from './helpers/fixtures.js';

describe('perceptual hash (vision cost rule 1)', () => {
  it('is stable for identical pixels and near-identical for tiny changes', () => {
    const a = perceptualHash(SCREENS.list);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(perceptualHash(SCREENS.list)).toBe(a);
    expect(hammingDistance(a, perceptualHash(SCREENS.listNoise))).toBeLessThanOrEqual(2);
  });

  it('separates different layouts', () => {
    const a = perceptualHash(SCREENS.list);
    expect(hammingDistance(a, perceptualHash(SCREENS.detail))).toBeGreaterThan(10);
    expect(hammingDistance(a, perceptualHash(SCREENS.dialog))).toBeGreaterThan(10);
  });

  it('counts bits correctly', () => {
    expect(hammingDistance('0000000000000000', 'ffffffffffffffff')).toBe(64);
    expect(hammingDistance('0000000000000001', '0000000000000000')).toBe(1);
  });
});

describe('crops (vision cost rule 3)', () => {
  it('crops with padding, clamped to the image', () => {
    const png = solidPng(100, 50, [255, 255, 255], [{ rect: { left: 10, top: 10, width: 5, height: 5 }, rgb: [255, 0, 0] }]);
    const { png: crop, rect } = cropPng(png, { left: 10, top: 10, width: 5, height: 5 }, 20);
    expect(rect).toEqual({ left: 0, top: 0, width: 35, height: 35 });
    const img = decodePng(crop);
    expect([img.width, img.height]).toEqual([35, 35]);
    const i = (12 * 35 + 12) * 4;
    expect([img.data[i], img.data[i + 1], img.data[i + 2]]).toEqual([255, 0, 0]);
  });

  it('builds rects around points inside the bounds', () => {
    expect(rectAround([5, 5], 100, { width: 1280, height: 720 })).toEqual({ left: 0, top: 0, width: 100, height: 100 });
    expect(rectAround([1279, 719], 100, { width: 1280, height: 720 })).toEqual({ left: 1180, top: 620, width: 100, height: 100 });
    expect(padRect({ left: 5, top: 5, width: 10, height: 10 }, 10, { width: 20, height: 20 })).toEqual({
      left: 0,
      top: 0,
      width: 20,
      height: 20,
    });
  });

  it('makes contract-valid image refs', () => {
    const ref = imageRefFor(SCREENS.list);
    expect(ImageRef.parse(ref)).toMatchObject({ mime: 'image/png', width: 320, height: 180 });
  });
});
