// A refused model call inside the real browser (Playwright Chromium + Midscene): Midscene wraps the provider's error
// into "failed to locate" and loses the HTTP status, so the hands type the refusal where the status is still known.
// The class covered: a vision provider out of credits (402) on every call. Locating the element is then an infra
// error (thrown), not "the element isn't there" (null); an act reports the refusal with its outcome.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type InfraError, Persona, Timeouts, VisionCostPolicy } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserHands } from '../src/runtime/browser.js';
import { VisionClient } from '../src/vision/client.js';
import { InfraFailure } from '../src/vision/infra.js';
import { VisionOutageGuard } from '../src/vision/outage.js';
import { hasChromium } from './helpers/chromium.js';
import { visionEndpoint } from './helpers/fixtures.js';
import { serveStatic, TEST_PAGE_DIR } from './helpers/static-server.js';

describe.skipIf(!hasChromium)('a vision provider out of credits, seen from the browser', () => {
  let site: Awaited<ReturnType<typeof serveStatic>>;
  let refusing: Server;
  let hands: BrowserHands;
  let guard: VisionOutageGuard;
  const ends: (InfraError | null)[] = [];

  beforeAll(async () => {
    site = await serveStatic(TEST_PAGE_DIR);
    refusing = createServer((_req, res) => {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Insufficient credits', code: 402 } }));
    });
    await new Promise<void>((r) => refusing.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(refusing.address() as AddressInfo).port}/v1`;
    // A limit no refusal reaches: the test sees every refusal the browser reports, not only the first.
    guard = new VisionOutageGuard(new VisionClient(visionEndpoint(url)), (_r, infra) => ends.push(infra), 1_000);
    hands = new BrowserHands({
      appUrl: `${site.url}#/reports`,
      persona: Persona.parse({ id: 'per_test0001', name: 'p', system_prompt: 'x' }),
      vision: { insight: visionEndpoint(url), locate: null, cost: VisionCostPolicy.parse({}) },
      timeouts: Timeouts.parse({ settle_ms: 50 }),
      visionCaller: guard,
    });
    await hands.start();
  }, 60_000);
  afterAll(async () => {
    await hands?.close();
    refusing?.close();
    await site?.close();
  });

  it('locating an element throws the refusal instead of "not found"', async () => {
    const e = await hands.locate('the Save button').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(InfraFailure);
    expect((e as InfraFailure).infra).toMatchObject({
      service: 'vision',
      kind: 'budget',
      http_status: 402,
      provider_message: 'Insufficient credits',
    });
    expect(ends[0]).toMatchObject({ kind: 'budget' });
  }, 60_000);

  it('an act reports the refusal with its outcome', async () => {
    const r = await hands.act('click the Save button', { timeoutMs: 30_000 });
    expect(r.status).not.toBe('ok');
    expect(r.infra).toMatchObject({ kind: 'budget', http_status: 402 });
    expect(guard.last?.kind).toBe('budget');
  }, 60_000);
});
