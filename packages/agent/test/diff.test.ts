// Classification by trying (spec §21.3) on the shared fixture screenshots: a cheap pixel diff tells exit, local
// action and inert apart, without any vision call.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ScreenObservation, Step } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { actionOutcome, classifyChange, pixelDiff } from '../src/explore/diff.js';
import { decodePng, encodePng } from '../src/image/png.js';

const FIX = new URL('../../shared/fixtures/', import.meta.url);
const blob = (sha: string): Buffer => readFileSync(fileURLToPath(new URL(`blobs/${sha}.png`, FIX)));
const json = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`taskboard/${name}.json`, FIX)), 'utf8')) as T;

const steps = json<Step[]>('steps');
const observations = json<ScreenObservation[]>('observations');
const navAct = steps.find((s) => s.tool === 'act' && s.screenshot_before && s.screenshot_before.sha256 !== s.screenshot_after.sha256)!;
const before = blob(navAct.screenshot_before!.sha256);
const after = blob(navAct.screenshot_after.sha256);
const dialog = observations.find((o) => o.description.overlay && o.image.sha256 !== navAct.screenshot_before!.sha256)!;

/** Paint a filled box onto a copy of a screenshot. */
function paint(png: Buffer, box: { left: number; top: number; width: number; height: number }, rgb: [number, number, number]): Buffer {
  const img = decodePng(png);
  const data = Buffer.from(img.data);
  for (let y = box.top; y < box.top + box.height; y++)
    for (let x = box.left; x < box.left + box.width; x++) {
      const i = (y * img.width + x) * 4;
      data[i] = rgb[0];
      data[i + 1] = rgb[1];
      data[i + 2] = rgb[2];
    }
  return encodePng({ ...img, data });
}

describe('pixel-diff classification (fixture screenshots)', () => {
  it('identical screenshots are inert', () => {
    const d = pixelDiff(before, before);
    expect(d.share).toBe(0);
    expect(d.box).toBeNull();
    expect(classifyChange(d)).toBe('none');
  });

  it('a caret blink or a 1-px focus ring is noise, not a change', () => {
    const caret = paint(before, { left: 600, top: 300, width: 2, height: 18 }, [0, 0, 0]);
    expect(classifyChange(pixelDiff(before, caret))).toBe('none');
  });

  it('small real effects count: a ticked checkbox, a few typed letters', () => {
    const tick = paint(before, { left: 400, top: 300, width: 12, height: 12 }, [37, 99, 235]);
    expect(classifyChange(pixelDiff(before, tick))).toBe('local');
    const typed = paint(before, { left: 420, top: 340, width: 44, height: 10 }, [20, 20, 20]);
    expect(classifyChange(pixelDiff(before, typed))).toBe('local');
  });

  it('a dropdown opening in place is a local action, with the changed box', () => {
    const menu = paint(before, { left: 500, top: 200, width: 180, height: 120 }, [250, 250, 250]);
    const d = pixelDiff(before, menu);
    expect(classifyChange(d)).toBe('local');
    expect(d.box).toMatchObject({ left: expect.any(Number), width: expect.any(Number) });
    expect(d.box!.left).toBeGreaterThanOrEqual(500);
    expect(d.box!.left + d.box!.width).toBeLessThanOrEqual(680);
  });

  it('navigating to another screen is an exit', () => {
    const d = pixelDiff(before, after);
    expect(classifyChange(d)).not.toBe('none');
    expect(actionOutcome(classifyChange(d), null)).toBe(classifyChange(d) === 'major' ? 'exit' : 'local');
    // Identification wins over pixels: different screens are an exit even when the pixels say local.
    expect(actionOutcome('local', { beforeKey: 'a', afterKey: 'b', beforeScreen: 'scr_a', afterScreen: 'scr_b' })).toBe('exit');
    expect(actionOutcome('major', { beforeKey: 'a', afterKey: 'a', beforeScreen: 'scr_a', afterScreen: 'scr_a' })).toBe('local');
  });

  it('a dialog over the screen changes identity (overlay) and counts as an exit', () => {
    const d = pixelDiff(before, blob(dialog.image.sha256));
    expect(classifyChange(d)).not.toBe('none');
    expect(
      actionOutcome(classifyChange(d), {
        beforeKey: 'tasks|list|',
        afterKey: `tasks|list|${dialog.description.overlay}`,
        beforeScreen: null,
        afterScreen: null,
      }),
    ).toBe('exit');
  });

  it('limits the diff to a region (hover pre-check)', () => {
    const hover = paint(before, { left: 100, top: 100, width: 60, height: 20 }, [200, 220, 255]);
    expect(classifyChange(pixelDiff(before, hover, { left: 80, top: 80, width: 100, height: 60 }))).toBe('local');
    expect(classifyChange(pixelDiff(before, hover, { left: 700, top: 400, width: 100, height: 60 }))).toBe('none');
  });

  it('a different size counts as fully changed', () => {
    const small = encodePng({ width: 10, height: 10, data: Buffer.alloc(400, 255) });
    expect(classifyChange(pixelDiff(before, small))).toBe('major');
  });
});
