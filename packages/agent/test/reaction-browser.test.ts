// The reaction watch on a real browser: a scripted page whose button reacts 300 ms after a real click, while the act's
// helper keeps going for seconds after the click (Midscene waits and re-plans before it returns). The browser runs
// the act's input hook right before the click reaches the page, and the hands time the reaction from real frames.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Persona, Timeouts, VisionCostPolicy } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SharedHands } from '../src/hands/index.js';
import { credentialHands } from '../src/masking/index.js';
import { BrowserHands } from '../src/runtime/browser.js';
import type { ActOptions, ActOutcome } from '../src/runtime/hands.js';
import { VisionClient } from '../src/vision/client.js';
import { hasChromium } from './helpers/chromium.js';
import { visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';
import { serveStatic } from './helpers/static-server.js';

const PAGE = `<!doctype html><html><body style="margin:0;background:#fff">
<button id="open" style="position:absolute;left:40px;top:40px;width:200px;height:80px">Open</button>
<div id="panel" style="display:none;position:absolute;left:300px;top:40px;width:400px;height:300px;background:#c33"></div>
<script>
document.getElementById('open').addEventListener('click', () =>
  setTimeout(() => { document.getElementById('panel').style.display = 'block'; }, 300));
</script></body></html>`;

const HELPER_AFTER_INPUT_MS = 4_000;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The browser, with an act that does what a Midscene act does: plan, the Tap from the action space, then wait and re-plan. */
class ScriptedHelper extends BrowserHands {
  override act(_instruction: string, opts: ActOptions): Promise<ActOutcome> {
    const self = this as unknown as {
      agent: { fullActionSpace: { name: string; call: (p: unknown, c: unknown) => Promise<unknown> }[] };
      run: (label: string, fn: () => Promise<unknown>, o: ActOptions) => Promise<ActOutcome>;
    };
    const tap = self.agent.fullActionSpace.find((a) => a.name === 'Tap')!;
    return self.run(
      'act',
      async () => {
        await sleep(500); // planning
        await tap.call({ locate: { center: [140, 80], rect: { left: 40, top: 40, width: 200, height: 80 }, prompt: 'Open' } }, {});
        await sleep(HELPER_AFTER_INPUT_MS); // waiting after the action, then re-planning with a vision call
        return null;
      },
      opts,
    );
  }
}

describe.skipIf(!hasChromium)('reaction watch on a real browser', () => {
  let dir: string;
  let site: Awaited<ReturnType<typeof serveStatic>>;
  let vision: MockVision;
  let browser: ScriptedHelper;
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'rq-reaction-'));
    writeFileSync(path.join(dir, 'index.html'), PAGE);
    site = await serveStatic(dir);
    vision = await new MockVision().start();
    browser = new ScriptedHelper({
      appUrl: site.url,
      persona: Persona.parse({ id: 'per_test0001', name: 'p', system_prompt: 'x' }),
      vision: { insight: visionEndpoint(vision.url), locate: null, cost: VisionCostPolicy.parse({}) },
      timeouts: Timeouts.parse({ settle_ms: 50 }),
      visionCaller: new VisionClient(visionEndpoint(vision.url)),
    });
    await browser.start();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await vision?.stop();
    await site?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('times the 300 ms reaction from frames, though the helper returned seconds later', async () => {
    const hands = new SharedHands({ port: credentialHands(browser, []), graceMs: 3_000 });
    const r = await hands.act({ kind: 'instruction', text: 'click Open' }, { timeoutMs: 30_000 });
    expect(r.error).toBeNull();
    expect(r.observed?.inputs).toBe(1);
    const reaction = (r.observed?.firstReactionAt ?? Number.NaN) - r.inputAt;
    // The page's 300 ms, give or take a screenshot (the page's timer and the hands' clock aren't the same clock): never
    // the seconds the helper took. One or two checks (250 ms) after the reaction at most, on a loaded CI machine more.
    expect(reaction).toBeGreaterThanOrEqual(150);
    expect(reaction).toBeLessThan(1_500);
    expect(r.returnedAt - r.inputAt).toBeGreaterThanOrEqual(HELPER_AFTER_INPUT_MS);
    expect(vision.requests).toHaveLength(0);
  }, 30_000);
});
