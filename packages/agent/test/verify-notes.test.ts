// What the act-outcome check tells the brain, word for word: the note on each branch of verifyAct and the notes on a
// second click, no reaction and a response inside the grace period. The brain acts on these notes, so each is pinned.

import { describe, expect, it } from 'vitest';
import { type Expectation, noReactionNote, responseNote, secondClickNote, type VerifyInput, verifyAct } from '../src/explore/verify.js';
import { solidPng } from '../src/image/png.js';
import type { VisionCaller } from '../src/vision/client.js';
import { visionEndpoint } from './helpers/fixtures.js';

/** A vision caller that answers yes and records the prompts and the image it was given. */
function yesVision(): VisionCaller & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    endpoint: visionEndpoint('http://127.0.0.1:9/v1'),
    async call(_image, prompt) {
      prompts.push(prompt);
      return {
        text: JSON.stringify({ explanation: 'it does', answer: 'yes' }),
        reasoning: null,
        usage: { input: 1, output: 1 },
        ms: 1,
        model: 'stub',
      };
    },
  };
}

const png = solidPng(8, 8, [255, 255, 255]);
const SCREEN: Expectation = { kind: 'screen', screenId: 'scr_settings1', name: 'Settings' };
const LOCAL: Expectation = { kind: 'local', what: 'a menu opens' };

function input(over: Partial<VerifyInput>): VerifyInput {
  return {
    instruction: 'click the Settings button',
    outcome: 'exit',
    retried: false,
    expect: null,
    afterScreenId: 'scr_other0001',
    afterPng: png,
    changedBox: null,
    ...over,
  };
}

describe('verifyAct: the note on each branch', () => {
  it('nothing changed: failed, and says whether a precise-locate retry also changed nothing', async () => {
    const once = await verifyAct(null, input({ outcome: 'inert' }));
    expect(once).toEqual({
      verification: { outcome: 'inert', retried: false, verified: false, method: 'pixel', note: 'nothing visible changed' },
      vision: null,
    });
    const twice = await verifyAct(null, input({ outcome: 'inert', retried: true }));
    expect(twice.verification).toMatchObject({
      retried: true,
      verified: false,
      note: 'nothing visible changed, also not after a retry with precise locate',
    });
  });

  it('nothing changed on an act that may be invisible (a hover): neither verified nor failed', async () => {
    const r = await verifyAct(null, input({ outcome: 'inert', instruction: 'hover the Settings button' }));
    expect(r.verification).toEqual({
      outcome: 'inert',
      retried: false,
      verified: null,
      method: 'pixel',
      note: 'nothing visible changed (may be expected for this action)',
    });
  });

  it('a change with no expectation is verified by the pixels alone', async () => {
    const r = await verifyAct(yesVision(), input({ outcome: 'local' }));
    expect(r).toEqual({ verification: { outcome: 'local', retried: false, verified: true, method: 'pixel', note: null }, vision: null });
  });

  it('the expected screen identified: verified without a vision call, and says which screen', async () => {
    const vision = yesVision();
    const r = await verifyAct(vision, input({ expect: SCREEN, afterScreenId: 'scr_settings1' }));
    expect(r).toEqual({
      verification: { outcome: 'exit', retried: false, verified: true, method: 'pixel', note: 'reached Settings' },
      vision: null,
    });
    expect(vision.prompts).toEqual([]);
  });

  it('another screen identified: a vision check asks about the expected one by name', async () => {
    const vision = yesVision();
    const r = await verifyAct(vision, input({ expect: SCREEN }));
    expect(vision.prompts[0]).toContain('Is this the "Settings" screen of the app?');
    expect(r.verification).toMatchObject({ verified: true, method: 'vision', note: 'reached Settings (vision check)' });
  });

  it('the expected screen with no vision caller: says what was expected', async () => {
    const r = await verifyAct(null, input({ expect: SCREEN, afterScreenId: null }));
    expect(r).toEqual({
      verification: { outcome: 'exit', retried: false, verified: null, method: 'none', note: 'expected Settings; not identified' },
      vision: null,
    });
  });

  it('an expected change in place that happened in place: verified by the pixels, no vision call', async () => {
    const vision = yesVision();
    const r = await verifyAct(vision, input({ expect: LOCAL, outcome: 'local' }));
    expect(r).toEqual({ verification: { outcome: 'local', retried: false, verified: true, method: 'pixel', note: null }, vision: null });
    expect(vision.prompts).toEqual([]);
  });

  it('an expected change in place that led elsewhere: says so without vision, asks about the action with it', async () => {
    const none = await verifyAct(null, input({ expect: LOCAL }));
    expect(none).toEqual({
      verification: {
        outcome: 'exit',
        retried: false,
        verified: null,
        method: 'none',
        note: 'expected a change in place, got another screen',
      },
      vision: null,
    });
    const vision = yesVision();
    const r = await verifyAct(vision, input({ expect: LOCAL }));
    expect(vision.prompts[0]).toContain('Does the screen show the result of this action: "click the Settings button" (a menu opens)?');
    expect(r.verification).toMatchObject({ verified: true, method: 'vision', note: 'it does' });
  });
});

describe('the notes on a click and its response', () => {
  it('a second click that worked: names the wait when there was one', () => {
    expect(secondClickNote(3000)).toBe(
      'second click: the first click on this element changed nothing for 3000 ms; a second click on the SAME element ' +
        'worked. The app ignores the first click: report_suspect it, with a symptom_check about the screen after the ' +
        'first click (e.g. "Is the dialog still closed?"; the gate checks the screen at the end of the wait).',
    );
    expect(secondClickNote(0)).toMatch(/^second click: the first click on this element changed nothing; a second/);
  });

  it('no reaction to either click: names the wait when there was one', () => {
    expect(noReactionNote(3000)).toBe(
      'no reaction: nothing changed for 3000 ms after the click, and a second click on the SAME element changed ' +
        'nothing either. If this element should do something (a button, a link, a control), report_suspect it as an ' +
        'element that does not react, with a symptom_check about the unchanged screen (e.g. "Is the dialog still ' +
        'closed?"). If it only looks clickable, move on.',
    );
    expect(noReactionNote(0)).toMatch(/^no reaction: nothing changed after the click,/);
  });

  it('a response is slow only above the limit, and an unknown time reads as 0 ms', () => {
    expect(responseNote({ response_ms: 1001, slow_response_ms: 1000 })).toBe(
      'slow response: the screen changed 1001 ms after the action (limit 1000 ms). Rover records a Slow response ' +
        'finding itself; do not report it.',
    );
    expect(responseNote({ response_ms: 1000, slow_response_ms: 1000 })).toBe('the screen changed 1000 ms after the action.');
    expect(responseNote({ response_ms: null, slow_response_ms: 1000 })).toBe('the screen changed 0 ms after the action.');
  });
});
