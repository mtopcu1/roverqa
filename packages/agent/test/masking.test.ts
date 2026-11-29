// Credential-field masking: typed credentials are blurred in every stored screenshot (spec §10).
import type { Rect, Step, SubStep } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { decodePng, solidPng } from '../src/image/png.js';
import { blurRects, CredentialFieldMasker, credentialHands, credentialInputs, MASK_PADDING_PX } from '../src/masking/index.js';
import type { MappedSubSteps } from '../src/runtime/dump.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

// Fixture: a login form with a text field; "typed" glyphs are dark bars inside the field.
const FIELD: Rect = { left: 60, top: 60, width: 200, height: 28 };
const glyphs = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    rect: { left: FIELD.left + 6 + i * 9, top: FIELD.top + 7, width: 5, height: 14 },
    rgb: [20, 20, 20] as [number, number, number],
  }));
const form = (typed: number) =>
  solidPng(
    320,
    180,
    [250, 250, 250],
    [
      { rect: { left: 0, top: 0, width: 320, height: 30 }, rgb: [40, 60, 120] },
      { rect: FIELD, rgb: [235, 235, 235] },
      ...glyphs(typed),
      { rect: { left: 60, top: 120, width: 90, height: 30 }, rgb: [40, 160, 90] },
    ],
  );
const LOGIN_EMPTY = form(0);
const LOGIN_TYPED = form(12);

/** Max per-channel spread of the pixels in a rect: ~0 for a flat area, large where glyphs are visible. */
function spread(png: Buffer, r: Rect): number {
  const img = decodePng(png);
  let lo = 255;
  let hi = 0;
  for (let y = r.top; y < r.top + r.height; y++)
    for (let x = r.left; x < r.left + r.width; x++) {
      const v = img.data[(y * img.width + x) * 4]!;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  return hi - lo;
}
const inner = { left: FIELD.left + 4, top: FIELD.top + 6, width: FIELD.width - 8, height: FIELD.height - 12 };

function sub(index: number, over: Partial<SubStep>): SubStep {
  return {
    index,
    kind: 'action',
    status: 'finished',
    started_at: '2026-11-24T12:00:00.000Z',
    duration_ms: 5,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: null,
    center: null,
    rect: null,
    action_type: null,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
    ...over,
  };
}

/** Midscene dump of "type the password": locate the field, Input the credential, then a plan on the typed screen. */
function typingDump(after: Buffer, name = 'demo-user'): MappedSubSteps {
  return {
    substeps: [
      sub(0, { kind: 'locate', locate_prompt: 'password field', rect: FIELD, center: [160, 74] }),
      sub(1, { action_type: 'Input', locate_prompt: 'password field', typed_text: `{{cred:${name}}}` }),
      sub(2, { kind: 'plan', thought: 'typed, done' }),
    ],
    planShots: new Map([[2, after]]),
    tokens: { input: 0, output: 0, calls: 0 },
  };
}

describe('blur', () => {
  it('flattens the field on a fixture screenshot and leaves everything else untouched', () => {
    expect(spread(LOGIN_TYPED, inner)).toBeGreaterThan(200);
    const { png, rects } = blurRects(LOGIN_TYPED, [FIELD]);
    expect(rects).toEqual([{ left: 56, top: 56, width: 208, height: 36 }]);
    // Glyphs are gone: the field is a near-uniform wash.
    expect(spread(png, inner)).toBeLessThan(40);
    // A blurred empty field and a blurred typed field don't reveal the length: both are washes.
    expect(spread(blurRects(LOGIN_EMPTY, [FIELD]).png, inner)).toBeLessThan(40);
    const a = decodePng(LOGIN_TYPED);
    const b = decodePng(png);
    const pad = MASK_PADDING_PX;
    for (let y = 0; y < a.height; y++)
      for (let x = 0; x < a.width; x++) {
        const inside =
          x >= FIELD.left - pad && x < FIELD.left + FIELD.width + pad && y >= FIELD.top - pad && y < FIELD.top + FIELD.height + pad;
        if (inside) continue;
        const i = (y * a.width + x) * 4;
        if (a.data[i] !== b.data[i]) throw new Error(`pixel outside the mask changed at ${x},${y}`);
      }
  });

  it('is a no-op without rects and clamps rects to the image', () => {
    expect(blurRects(LOGIN_TYPED, []).png).toBe(LOGIN_TYPED);
    const { rects } = blurRects(LOGIN_TYPED, [{ left: 300, top: 170, width: 100, height: 100 }]);
    expect(rects).toEqual([{ left: 296, top: 166, width: 24, height: 14 }]);
  });
});

describe('credential inputs from Midscene sub-steps', () => {
  it('finds Input sub-steps that typed a maskable credential, with the located rect', () => {
    const { substeps } = typingDump(LOGIN_TYPED);
    expect(credentialInputs(substeps, [{ name: 'demo-user' }])).toEqual([{ index: 1, rect: FIELD }]);
    expect(credentialInputs(substeps, [{ name: 'demo-user', mask_in_screenshots: false }])).toEqual([]);
    expect(credentialInputs(substeps, [{ name: 'other' }])).toEqual([]);
    // No rect anywhere: a field-sized box around the click point.
    const centerOnly = [sub(0, { action_type: 'Input', typed_text: 'x {{cred:demo-user}}', center: [160, 74] })];
    expect(credentialInputs(centerOnly, [{ name: 'demo-user' }])[0]!.rect).toEqual({ left: 0, top: 50, width: 320, height: 48 });
    // Plain text input is not masked.
    expect(credentialInputs([sub(0, { action_type: 'Input', typed_text: 'hello', rect: FIELD })], [{ name: 'demo-user' }])).toEqual([]);
  });

  it('masks plan shots after the typing, later shots of the same screen, not another screen, and the form again', () => {
    const m = new CredentialFieldMasker([{ name: 'demo-user' }]);
    m.beginAct(typingDump(LOGIN_TYPED).substeps);
    expect(m.planShot(1, LOGIN_EMPTY).masked).toBe(false);
    const plan = m.planShot(2, LOGIN_TYPED);
    expect(plan.masked).toBe(true);
    expect(spread(plan.png, inner)).toBeLessThan(40);
    m.endAct();
    expect(m.shot(LOGIN_TYPED).masked).toBe(true);
    expect(m.shot(LOGIN_TYPED).masked).toBe(true);
    // Navigated away: the field is gone, nothing else gets blurred.
    expect(m.shot(SCREENS.dialog).masked).toBe(false);
    // Back on the form (a dialog closed): the field is remembered for its screen.
    expect(m.shot(LOGIN_TYPED).masked).toBe(true);
  });
});

describe('session host masks before upload', () => {
  let vision: MockVision;
  beforeAll(async () => {
    // The acts type on the sign-in form: the login check says so.
    vision = await new MockVision((req, i) =>
      req.prompt.includes('STRUCTURE')
        ? JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(i) })
        : req.prompt.includes('sign-in')
          ? '{"answer":"yes","explanation":"A sign-in form."}'
          : 'OK',
    ).start();
  });
  afterAll(() => vision.stop());

  it('uploads only masked screenshots once a credential was typed, and marks their ImageRefs', async () => {
    const link = new FakeLink({ 'screen.identify': (p) => memoryMatcher().identify(p) });
    const hands = new FakeHands(LOGIN_EMPTY, [{ after: LOGIN_TYPED, mapped: typingDump(LOGIN_TYPED) }]);
    const host = new SessionHost(sessionContext(), hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    await host.act('Type {{cred:demo-user}} into the password field');
    expect(hands.acts[0]).toContain('s3cret-pass');

    const step = (link.of('step') as { step: Step }[])[0]!.step;
    expect(step.screenshot_before?.masked).toBe(false);
    expect(step.screenshot_after?.masked).toBe(true);
    expect(step.substeps[2]!.screenshot?.masked).toBe(true);
    // No stored image shows the typed glyphs.
    for (const [sha, bytes] of link.blobs) {
      if (sha === step.screenshot_before?.sha256) continue;
      expect(spread(bytes, inner), sha).toBeLessThan(40);
    }
    expect([...link.blobs.values()].some((b) => b.equals(LOGIN_TYPED))).toBe(false);
  });

  it('marks a screenshot masked when the field was typed before the session took the hands (repro brain attempt)', async () => {
    const link = new FakeLink({ 'screen.identify': (p) => memoryMatcher().identify(p) });
    const ctx = sessionContext();
    // The repro attempt signs in on these hands first, then hands them to the brain's session.
    const hands = credentialHands(new FakeHands(LOGIN_EMPTY, [{ after: LOGIN_TYPED, mapped: typingDump(LOGIN_TYPED) }]), ctx.credentials);
    await hands.screenshot();
    await hands.act('Type {{cred:demo-user}} into the password field', { timeoutMs: 1000 });
    const host = new SessionHost(ctx, hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    await host.call('look', {});
    const step = (link.of('step') as { step: Step }[])[0]!.step;
    // Before: the session's own masker never saw the field, so the blurred image was recorded as not masked.
    expect(step.screenshot_after.masked).toBe(true);
    expect(spread(link.blobs.get(step.screenshot_after.sha256)!, inner)).toBeLessThan(40);
  });

  it('does not blur the next screen when the act that typed the credential navigated away (login → board)', async () => {
    const link = new FakeLink({ 'screen.identify': (p) => memoryMatcher().identify(p) });
    // Plan shot on the typed login form, then the act lands on another screen.
    const hands = new FakeHands(LOGIN_EMPTY, [{ after: SCREENS.dialog, mapped: typingDump(LOGIN_TYPED) }]);
    const host = new SessionHost(sessionContext(), hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    await host.act('Log in with {{cred:demo-user}}');
    const step = (link.of('step') as { step: Step }[])[0]!.step;
    expect(step.substeps[2]!.screenshot?.masked).toBe(true);
    expect(step.screenshot_after.masked).toBe(false);
    expect(link.blobs.get(step.screenshot_after.sha256)!.equals(SCREENS.dialog)).toBe(true);
  });
});
