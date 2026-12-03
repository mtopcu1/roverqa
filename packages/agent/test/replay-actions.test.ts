// Replay of recorded actions on a real page: each action type reaches the page as the input it recorded. A replay
// that sends the wrong input (a double click for a tap, every scroll downwards, a lost Escape) doesn't reproduce
// the bug, and nothing else would go red. Skipped where Playwright's Chromium isn't installed (CI installs one:
// chromium.test.ts fails there without it).
import type { ReplayAction } from '@roverqa/shared';
import { type Browser, chromium, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BrowserPort as Hands } from '../src/hands/port.js';
import { asReplayDriver, performOnPage } from '../src/hands/recorded.js';
import { hasChromium } from './helpers/chromium.js';

/** A recorded action with nothing set but what the test passes. */
const act = (patch: Partial<ReplayAction> & Pick<ReplayAction, 'action_type'>): ReplayAction => ({
  center: null,
  text: null,
  key: null,
  scroll: null,
  locate_prompt: null,
  ...patch,
});

/**
 * A page that records what it receives: mouse events on a target box, keys, the scroll position and a text field.
 * The page is 4000 × 4000 px, so it scrolls both ways.
 */
const RECORDER = `<body style="margin:0;width:4000px;height:4000px">
  <div id="box" style="position:fixed;left:40px;top:40px;width:120px;height:60px;background:#ccc">Box</div>
  <input id="field" style="position:fixed;left:40px;top:140px;width:200px;height:30px" value="">
  <script>
    window.events = [];
    const box = document.getElementById('box');
    for (const t of ['click', 'dblclick', 'contextmenu', 'mouseover'])
      box.addEventListener(t, (e) => { if (t === 'contextmenu') e.preventDefault(); events.push(t + ':' + e.button); });
    document.addEventListener('keydown', (e) => events.push('key:' + (e.ctrlKey ? 'Control+' : '') + e.key));
  </script></body>`;

const BOX: [number, number] = [100, 70];
const FIELD: [number, number] = [140, 155];

describe.skipIf(!hasChromium)('replay on a real page', () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(RECORDER);
    // Park the mouse off the box, so a hover is a new mouseover.
    await page.mouse.move(700, 500);
  });

  afterEach(async () => {
    await page.close();
  });

  const events = () => page.evaluate('window.events') as Promise<string[]>;
  const scroll = () => page.evaluate('[window.scrollX, window.scrollY]') as Promise<number[]>;
  const field = () => page.inputValue('#field');

  it('Tap is one left click, not a double click', async () => {
    await performOnPage(page, act({ action_type: 'Tap', center: BOX }));
    expect((await events()).filter((e) => !e.startsWith('mouseover'))).toEqual(['click:0']);
  });

  it('DoubleClick is a double click', async () => {
    await performOnPage(page, act({ action_type: 'DoubleClick', center: BOX }));
    expect(await events()).toContain('dblclick:0');
  });

  it('RightClick opens the context menu with the right button and makes no left click', async () => {
    await performOnPage(page, act({ action_type: 'RightClick', center: BOX }));
    const seen = await events();
    expect(seen).toContain('contextmenu:2');
    expect(seen).not.toContain('click:0');
  });

  it('Hover moves the mouse onto the target without clicking', async () => {
    await performOnPage(page, act({ action_type: 'Hover', center: BOX }));
    expect(await events()).toEqual(['mouseover:0']);
  });

  it.each([
    ['Esc', 'key:Escape'],
    ['Return', 'key:Enter'],
    ['Enter', 'key:Enter'],
    ['Ctrl+A', 'key:Control+A'],
  ])('KeyboardPress "%s" reaches the page as %s', async (key, expected) => {
    await performOnPage(page, act({ action_type: 'KeyboardPress', key }));
    expect((await events()).at(-1)).toBe(expected);
  });

  it('Scroll goes the recorded way: down, then up, right, then left', async () => {
    await performOnPage(page, act({ action_type: 'Scroll', scroll: { direction: 'down', distance_px: 400 } }));
    await expect.poll(scroll).toEqual([0, 400]);
    await performOnPage(page, act({ action_type: 'Scroll', scroll: { direction: 'up', distance_px: 300 } }));
    await expect.poll(scroll).toEqual([0, 100]);
    await performOnPage(page, act({ action_type: 'Scroll', scroll: { direction: 'right', distance_px: 500 } }));
    await expect.poll(scroll).toEqual([500, 100]);
    await performOnPage(page, act({ action_type: 'Scroll', scroll: { direction: 'left', distance_px: 200 } }));
    await expect.poll(scroll).toEqual([300, 100]);
  });

  it('Scroll without a distance moves 85% of the viewport', async () => {
    await performOnPage(page, act({ action_type: 'Scroll', scroll: { direction: 'down', distance_px: null } }));
    await expect.poll(scroll).toEqual([0, 510]);
  });

  it('Input replaces the field value with the recorded text', async () => {
    await page.fill('#field', 'old text');
    await performOnPage(page, act({ action_type: 'Input', center: FIELD, text: 'new text' }));
    expect(await field()).toBe('new text');
  });

  it('ClearInput empties the field', async () => {
    await page.fill('#field', 'something typed');
    await performOnPage(page, act({ action_type: 'ClearInput', center: FIELD }));
    expect(await field()).toBe('');
  });

  it('Sleep does nothing to the page', async () => {
    await performOnPage(page, act({ action_type: 'Sleep' }));
    expect(await events()).toEqual([]);
  });

  it.each([
    ['Tap', /Tap without coordinates/],
    ['DoubleClick', /DoubleClick without coordinates/],
    ['RightClick', /RightClick without coordinates/],
    ['Hover', /Hover without coordinates/],
    ['KeyboardPress', /without a key/],
    ['Teleport', /cannot replay action type Teleport/],
  ])('%s that cannot be replayed throws (the runner falls back to an AI-located step)', async (type, error) => {
    await expect(performOnPage(page, act({ action_type: type }))).rejects.toThrow(error);
  });

  it('asReplayDriver gives hands with a page the perform capability', async () => {
    const hands = { page } as unknown as Hands;
    const driver = asReplayDriver(hands);
    await driver.perform(act({ action_type: 'Tap', center: BOX }));
    expect(await events()).toContain('click:0');
    expect(asReplayDriver(driver)).toBe(driver);
    expect(() => asReplayDriver({ page: null } as unknown as Hands)).toThrow(/no browser page/);
  });
});
