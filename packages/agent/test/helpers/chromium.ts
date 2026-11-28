// Is Playwright's Chromium installed? The real-browser tests skip without it on a developer machine. In CI
// (`CI` set) its absence is a failure instead: see chromium.test.ts.
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

export const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();
