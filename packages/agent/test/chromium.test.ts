// CI must run the real-browser tests (replay, route_to, drag, date inputs): they skip without Chromium, which would
// leave deterministic replay untested with a green CI. This fails instead when CI has no browser.
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { hasChromium } from './helpers/chromium.js';

describe('real-browser tests', () => {
  it.runIf(!!process.env.CI)('have a Chromium to run on in CI', () => {
    expect(
      hasChromium,
      `Playwright's Chromium is missing (${chromium.executablePath()}): run \`pnpm --filter @roverqa/agent exec playwright install chromium\``,
    ).toBe(true);
  });
});
