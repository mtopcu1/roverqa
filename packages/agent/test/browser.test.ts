// Real Chromium against the in-process test page. Skipped where Playwright's Chromium isn't installed (CI installs
// no browsers); everything else in the agent is covered without a browser.
import { existsSync } from 'node:fs';
import { Persona, Timeouts, VisionCostPolicy } from '@roverqa/shared';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { hammingDistance, perceptualHash, pngSize } from '../src/image/png.js';
import { BrowserHands } from '../src/runtime/browser.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeLink, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';
import { serveStatic, TEST_PAGE_DIR } from './helpers/static-server.js';

const hasChromium = (() => {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

describe.skipIf(!hasChromium)('browser hands (Playwright Chromium + Midscene)', () => {
  let site: Awaited<ReturnType<typeof serveStatic>>;
  let vision: MockVision;
  let hands: BrowserHands;
  beforeAll(async () => {
    site = await serveStatic(TEST_PAGE_DIR);
    vision = await new MockVision().start();
    hands = new BrowserHands({
      appUrl: `${site.url}#/reports`,
      persona: Persona.parse({ id: 'per_test0001', name: 'p', system_prompt: 'x' }),
      vision: { insight: visionEndpoint(vision.url), locate: null, cost: VisionCostPolicy.parse({}) },
      timeouts: Timeouts.parse({ settle_ms: 50 }),
      visionCaller: new VisionClient(visionEndpoint(vision.url)),
    });
    await hands.start();
  }, 60_000);
  afterAll(async () => {
    await hands?.close();
    await vision?.stop();
    await site?.close();
  });

  it('renders at the persona viewport (default 1280×720, scale 1), viewport-only screenshots', async () => {
    const png = await hands.screenshot();
    expect(pngSize(png)).toEqual({ width: 1280, height: 720 });
  });

  it('gives Midscene PNG screenshots, so plan screenshots hash like after-shots', async () => {
    const iface = (hands as unknown as { agent: { interface: { screenshotBase64: () => Promise<string> } } }).agent.interface;
    const b64 = await iface.screenshotBase64();
    expect(b64.startsWith('data:image/png;base64,')).toBe(true);
    const png = Buffer.from(b64.split(',')[1]!, 'base64');
    expect(hammingDistance(perceptualHash(png), perceptualHash(await hands.screenshot()))).toBeLessThanOrEqual(2);
  });

  it('refuses Midscene Navigate outside the app (file://, other origins)', async () => {
    const space = (
      hands as unknown as { agent: { fullActionSpace: { name: string; call: (p: unknown, c: unknown) => Promise<unknown> }[] } }
    ).agent.fullActionSpace;
    const nav = space.find((a) => a.name === 'Navigate');
    expect(nav).toBeDefined();
    await expect(nav!.call({ url: 'file:///etc/hostname' }, {})).rejects.toThrow(/Navigate refused/);
    await expect(nav!.call({ url: 'https://attacker.example/' }, {})).rejects.toThrow(/Navigate refused/);
  });

  it('scrolls like a user and the screenshot changes', async () => {
    const before = perceptualHash(await hands.screenshot());
    await hands.scroll('down', 'to_end');
    const after = perceptualHash(await hands.screenshot());
    expect(hammingDistance(before, after)).toBeGreaterThan(2);
  });

  it('feeds the session host: look() through real screenshots and the mocked vision endpoint', async () => {
    const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
    const host = new SessionHost(sessionContext(), hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    const v = await host.call('look', {});
    expect(v.description.app_area).toBe('Tasks');
    expect(vision.requests.at(-1)!.images).toBe(1);
    expect(link.blobs.size).toBe(1);
  });
});
