// route_to (spec §21.5) against the in-process test page with real Chromium: recorded flows replay without
// planning, intermediate stops are confirmed with one yes/no question, and a hop that lands elsewhere is reported
// as a broken edge. Vision is mocked; Midscene's qwen3-vl locate answers a 0-1000 bbox. Skipped without Chromium.
import { Persona, Timeouts, VisionCostPolicy } from '@roverqa/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { BrowserHands } from '../src/runtime/browser.js';
import { VisionClient } from '../src/vision/client.js';
import { hasChromium } from './helpers/chromium.js';
import { FakeLink, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { CANNED_DESCRIPTION, MockVision, type VisionRequest } from './helpers/mock-vision.js';
import { serveStatic, TEST_PAGE_DIR } from './helpers/static-server.js';

/** Sidebar links of the test page at 1280×720, as 0-1000 boxes. */
const BOXES: Record<string, number[]> = {
  reports: [20, 165, 150, 210],
  settings: [20, 225, 150, 270],
  nowhere: [600, 900, 640, 940],
};
const SCREEN = { start: 'scr_tasks001', reports: 'scr_reports01', settings: 'scr_settings1' };

let notOn: string | null = null;
function responder(req: VisionRequest): string {
  const p = req.prompt;
  if (p.startsWith('Find:')) {
    const key = Object.keys(BOXES).find((k) => p.toLowerCase().includes(k)) ?? 'nowhere';
    return JSON.stringify({ bbox: BOXES[key] });
  }
  if (p.includes('yes/no question')) {
    const yes = !notOn || !p.includes(`"${notOn}"`);
    return JSON.stringify({ answer: yes ? 'yes' : 'no', explanation: yes ? 'matches' : `this is not ${notOn}` });
  }
  if (p.includes('STRUCTURE')) return JSON.stringify(CANNED_DESCRIPTION);
  return '{}';
}

describe.skipIf(!hasChromium)('route_to replay (real Chromium, test page)', () => {
  let site: Awaited<ReturnType<typeof serveStatic>>;
  let vision: MockVision;
  let hands: BrowserHands;
  beforeAll(async () => {
    site = await serveStatic(TEST_PAGE_DIR);
    vision = await new MockVision(responder).start();
    hands = new BrowserHands({
      appUrl: `${site.url}#/tasks`,
      persona: Persona.parse({ id: 'per_test0001', name: 'p', system_prompt: 'x' }),
      // Deep-locate off: the mock only answers Midscene's own locate prompt.
      vision: { insight: visionEndpoint(vision.url), locate: null, cost: VisionCostPolicy.parse({ crop_when_region_known: false }) },
      timeouts: Timeouts.parse({ settle_ms: 50, act_replan_limit: 1 }),
      visionCaller: new VisionClient(visionEndpoint(vision.url)),
    });
    await hands.start();
  }, 60_000);
  afterAll(async () => {
    await hands?.close();
    await vision?.stop();
    await site?.close();
  });
  beforeEach(async () => {
    notOn = null;
    await (hands as unknown as { page: { goto(u: string): Promise<unknown> } }).page.goto(`${site.url}#/tasks`);
  });

  const page = () => (hands as unknown as { page: { url(): string } }).page;

  function linkFor(path: { from: string; to: string; tap: string }[]) {
    return new FakeLink({
      'memory.route': () => ({
        from_start: false,
        path: path.map((h, i) => ({
          transition_id: `trn_hop0000${i}`,
          from_screen_id: h.from,
          to_screen_id: h.to,
          action: `click ${h.tap}`,
          replay: [{ aiTap: `${h.tap} link in the left sidebar` }],
        })),
      }),
      // Identification by the real page: what control would conclude from the description.
      'screen.identify': (p) => {
        const hash = page().url().split('#/')[1] ?? 'tasks';
        const id = hash.startsWith('settings') ? SCREEN.settings : hash.startsWith('reports') ? SCREEN.reports : SCREEN.start;
        const predicted = (p as { predicted_screen_id: string | null }).predicted_screen_id;
        return {
          outcome: 'matched',
          screen: { screen_id: id, name: id, visits: 1 },
          similarity: 1,
          candidates: [],
          unexpected: !!predicted && predicted !== id,
        };
      },
    });
  }

  it('replays recorded flows hop by hop and arrives, describing only the final stop', async () => {
    const link = linkFor([
      { from: SCREEN.start, to: SCREEN.reports, tap: 'Reports' },
      { from: SCREEN.reports, to: SCREEN.settings, tap: 'Settings' },
    ]);
    const host = new SessionHost(sessionContext(), hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    const before = vision.requests.length;
    const r = await host.call('route_to', { screen_id: SCREEN.settings });
    expect(r.outcome).toBe('arrived');
    expect(r.steps_total).toBe(2);
    expect(page().url()).toMatch(/#\/settings$/);
    const prompts = vision.requests.slice(before).map((q) => q.prompt);
    // Two locates, one yes/no stop check (intermediate), one describe (final). No planning calls.
    expect(prompts.filter((p) => p.startsWith('Find:'))).toHaveLength(2);
    expect(prompts.filter((p) => p.includes('yes/no question'))).toHaveLength(1);
    expect(prompts.filter((p) => p.includes('STRUCTURE'))).toHaveLength(1);
    const steps = link.of('step') as { step: { tool: string; result: { verification: { verified: boolean } } } }[];
    expect(steps.map((s) => s.step.tool)).toEqual(['route_to', 'route_to']);
    expect(steps.every((s) => s.step.result.verification.verified)).toBe(true);
    expect(link.of('route.edge_broken')).toHaveLength(0);
  }, 60_000);

  it('describes every stop when vision_cost.skip_on_route_prediction is off', async () => {
    const link = linkFor([
      { from: SCREEN.start, to: SCREEN.reports, tap: 'Reports' },
      { from: SCREEN.reports, to: SCREEN.settings, tap: 'Settings' },
    ]);
    const ctx = sessionContext({ cost: VisionCostPolicy.parse({ skip_on_route_prediction: false }) });
    const host = new SessionHost(ctx, hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    const before = vision.requests.length;
    const r = await host.call('route_to', { screen_id: SCREEN.settings });
    expect(r.outcome).toBe('arrived');
    expect(page().url()).toMatch(/#\/settings$/);
    const prompts = vision.requests.slice(before).map((q) => q.prompt);
    // No yes/no shortcut: each stop is described and identified.
    expect(prompts.filter((p) => p.includes('yes/no question'))).toHaveLength(0);
    expect(prompts.filter((p) => p.includes('STRUCTURE'))).toHaveLength(2);
    expect(link.of('route.edge_broken')).toHaveLength(0);
  }, 60_000);

  it('reports a broken edge when a stop is not the predicted screen', async () => {
    const link = linkFor([
      // Memory says tapping Reports leads to Settings: the app disagrees.
      { from: SCREEN.start, to: SCREEN.settings, tap: 'Reports' },
      { from: SCREEN.settings, to: SCREEN.reports, tap: 'Reports' },
    ]);
    notOn = SCREEN.settings;
    const host = new SessionHost(sessionContext(), hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
    const r = await host.call('route_to', { screen_id: SCREEN.reports });
    expect(r.outcome).toBe('failed');
    expect(r.failed_at_step).toBe(0);
    const broken = link.of('route.edge_broken') as { edge: { transition_id: string; expected_screen_id: string } }[];
    expect(broken).toHaveLength(1);
    expect(broken[0]!.edge).toMatchObject({ transition_id: 'trn_hop00000', expected_screen_id: SCREEN.settings });
  }, 60_000);
});
