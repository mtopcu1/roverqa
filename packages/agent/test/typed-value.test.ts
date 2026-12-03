// Typing into date, time and datetime-local inputs: the value the text means, read back. The parsing runs anywhere;
// the page tests need Playwright's Chromium (skipped where it isn't installed; CI installs it).
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { BrowserPort as Hands } from '../src/hands/port.js';
import { asReplayDriver, performOnPage } from '../src/hands/recorded.js';
import { type DateOrder, sameInputValue, toInputValue } from '../src/hands/typed-value.js';
import { credentialHands } from '../src/masking/index.js';
import { hasChromium } from './helpers/chromium.js';

const DMY: DateOrder = ['day', 'month', 'year'];
const MDY: DateOrder = ['month', 'day', 'year'];

describe('toInputValue', () => {
  it('reads dates in the locale order, ISO always', () => {
    expect(toInputValue('date', '25.12.2026', DMY)).toBe('2026-12-25');
    expect(toInputValue('date', '12/25/2026', MDY)).toBe('2026-12-25');
    expect(toInputValue('date', '2026-12-25', MDY)).toBe('2026-12-25');
    expect(toInputValue('date', '3/4/26', DMY)).toBe('2026-04-03');
    // Digits only, as typed into a segmented field: split by the order.
    expect(toInputValue('date', '25122026', DMY)).toBe('2026-12-25');
    expect(toInputValue('date', '12252026', MDY)).toBe('2026-12-25');
  });

  it('rejects impossible dates and non-dates', () => {
    expect(toInputValue('date', '31.02.2026', DMY)).toBeNull();
    expect(toInputValue('date', '12/25/2026', DMY)).toBeNull();
    expect(toInputValue('date', 'tomorrow', DMY)).toBeNull();
  });

  it('reads times, datetime-local, month and week', () => {
    expect(toInputValue('time', '14:30', DMY)).toBe('14:30');
    expect(toInputValue('time', '2:30 PM', MDY)).toBe('14:30');
    expect(toInputValue('time', '12:05 am', MDY)).toBe('00:05');
    expect(toInputValue('time', '1430', DMY)).toBe('14:30');
    expect(toInputValue('time', '25:00', DMY)).toBeNull();
    expect(toInputValue('datetime-local', '25.12.2026 14:30', DMY)).toBe('2026-12-25T14:30');
    expect(toInputValue('datetime-local', '2026-12-25T09:05', MDY)).toBe('2026-12-25T09:05');
    expect(toInputValue('datetime-local', '12/25/2026, 2:30 PM', MDY)).toBe('2026-12-25T14:30');
    expect(toInputValue('month', '2026-12', DMY)).toBe('2026-12');
    expect(toInputValue('week', '2026-W7', DMY)).toBe('2026-W07');
  });

  it('compares values ignoring a :00 seconds part', () => {
    expect(sameInputValue('14:30:00', '14:30')).toBe(true);
    expect(sameInputValue('2026-12-25T14:30', '2026-12-25T14:30:00.000')).toBe(true);
    expect(sameInputValue('2026-12-25', '2026-25-12')).toBe(false);
  });
});

const input = (text: string, at: [number, number]) => ({
  action_type: 'Input',
  center: at,
  text,
  key: null,
  scroll: null,
  locate_prompt: 'the field',
});

describe.skipIf(!hasChromium)('typing into date-like inputs (real Chromium)', () => {
  it('a segmented date input gets the intended value (regression: every digit went into one segment)', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 600, height: 300 }, locale: 'de-DE' });
      await page.setContent(`<body style="margin:0">
        <input id="d" type="date" style="position:absolute;left:10px;top:10px;width:200px;height:30px">
        <input id="t" type="time" style="position:absolute;left:10px;top:60px;width:200px;height:30px">
        <input id="dt" type="datetime-local" style="position:absolute;left:10px;top:110px;width:260px;height:30px">
        <input id="x" type="text" style="position:absolute;left:10px;top:160px;width:200px;height:30px">
        <script>window.changes = 0; document.getElementById('d').addEventListener('change', () => window.changes++);</script>
      </body>`);
      const noted: string[] = [];
      const note = (m: string) => void noted.push(m);
      await performOnPage(page, input('25.12.2026', [60, 25]), 0, note);
      await performOnPage(page, input('14:30', [60, 75]), 0, note);
      await performOnPage(page, input('25.12.2026 09:05', [60, 125]), 0, note);
      await performOnPage(page, input('hello', [60, 175]), 0, note);
      const v = await page.evaluate(`['d','t','dt','x'].map((id) => document.getElementById(id).value)`);
      expect(v).toEqual(['2026-12-25', '14:30', '2026-12-25T09:05', 'hello']);
      expect(await page.evaluate('window.changes')).toBe(1);
      expect(noted).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  it('a value that does not stick is noted, never silently ignored', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 600, height: 300 }, locale: 'en-US' });
      // The app clears the field on every input: the value read back is not the one typed.
      await page.setContent(`<body style="margin:0">
        <input id="d" type="date" style="position:absolute;left:10px;top:10px;width:200px;height:30px">
        <script>document.getElementById('d').addEventListener('input', (e) => { e.target.value = ''; });</script>
      </body>`);
      const noted: string[] = [];
      await performOnPage(page, input('12/25/2026', [60, 25]), 0, (m) => void noted.push(m));
      expect(noted).toEqual(['a date input reads "" after typing, expected "2026-12-25"']);
      // Text that isn't a date at all is noted too.
      await performOnPage(page, input('next friday', [60, 25]), 0, (m) => void noted.push(m));
      expect(noted[1]).toBe('the typed text is not a date value');
    } finally {
      await browser.close();
    }
  });
});

describe.skipIf(!hasChromium)('replaying typed credentials (real Chromium)', () => {
  it('types the value of a {{cred:name}} placeholder, into a text field and a date field', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 600, height: 300 }, locale: 'de-DE' });
      await page.setContent(`<body style="margin:0">
        <input id="p" type="text" style="position:absolute;left:10px;top:10px;width:200px;height:30px">
        <input id="d" type="date" style="position:absolute;left:10px;top:60px;width:200px;height:30px">
      </body>`);
      const credentials = [
        { name: 'password', value: 's3cret-pass' },
        { name: 'birthday', value: '25.12.2026' },
      ];
      // Substituted at the credential seam, right before the driver types it.
      const driver = credentialHands(asReplayDriver({ page } as unknown as Hands), credentials);
      await driver.perform(input('{{cred:password}}', [60, 25]));
      await driver.perform(input('{{cred:birthday}}', [60, 75]));
      const v = await page.evaluate(`['p','d'].map((id) => document.getElementById(id).value)`);
      expect(v).toEqual(['s3cret-pass', '2026-12-25']);
    } finally {
      await browser.close();
    }
  });
});
