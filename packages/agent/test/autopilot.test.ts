// Opt-in autopilot (Round A, brain.autopilot_obvious_steps): nothing left on this screen and exactly one target in
// memory → Rover picks it and routes there without a brain round trip.
import type { ShortlistTarget } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { renderToolOutput } from '../src/mcp/render.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION, defaultResponder, MockVision } from './helpers/mock-vision.js';

/** A bare screen: no elements, nothing below. Its checklist is done after Escape and a double-click. */
const BARE = JSON.stringify({ ...CANNED_DESCRIPTION, primary_controls: [], more_content: { below: false, right: false }, elements: [] });

const target = (id: string): ShortlistTarget => ({
  target_id: id,
  screen_id: 'scr_target001',
  screen_name: 'Members › List',
  area: 'Members',
  kind: 'element',
  element: { label: 'Invite', type: 'button', region: 'header' },
  region_band: null,
  score: 0.9,
  reason: 'untried, high confidence',
  random: false,
});

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision((r) => (r.prompt.includes('STRUCTURE of an app screen') ? BARE : defaultResponder(r))).start();
});
afterAll(() => vision.stop());

function make(on: boolean, targets: ShortlistTarget[]) {
  const picks: unknown[] = [];
  const link = new FakeLink({
    'screen.identify': memoryMatcher().identify,
    'steer.shortlist': () => ({
      shortlist_id: 'shl_test0001',
      targets,
      brake: null,
      random_share: 0.2,
      free_exploration: { offered: false, reason: 'n/a' },
    }),
    'steer.pick': (p: unknown) => {
      picks.push(p);
      return {
        pick_id: 'pck_test0001',
        kind: 'shortlist',
        claim_id: null,
        granted: true,
        held_by_other: false,
        expires_at: null,
        route_needed: true,
      };
    },
    // Memory's path starts on the screen it was asked from.
    'memory.route': (p: { from_screen_id: string | null }) => ({
      from_start: false,
      path: [
        {
          transition_id: 'trn_test0001',
          from_screen_id: p.from_screen_id ?? 'scr_x0000001',
          to_screen_id: 'scr_target001',
          action: 'click Members',
          replay: [{ aiTap: 'Members' }],
        },
      ],
    }),
  } as unknown as ConstructorParameters<typeof FakeLink>[0]);
  const hands = new FakeHands(SCREENS.list, [{ after: SCREENS.list }, { after: SCREENS.list }, { after: SCREENS.detail }]);
  const ctx = { ...sessionContext({ mode: 'discovery' }), brain: { autopilot_obvious_steps: on } as never };
  const host = new SessionHost(ctx, hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
  return { host, hands, link, picks };
}

async function exhaust(host: SessionHost) {
  await host.call('look', {});
  await host.call('act', { instruction: 'press Escape' });
  return host.call('act', { instruction: 'double-click the empty area' });
}

describe('autopilot (opt-in)', () => {
  it('picks the only target and routes there once the screen is exhausted', async () => {
    const { host, hands, picks } = make(true, [target('t1')]);
    const out = await exhaust(host);
    expect(picks[0]).toMatchObject({ target_id: 't1', why: expect.stringMatching(/^\(autopilot\) nothing left on this screen/) });
    expect(hands.replays).toEqual([[{ aiTap: 'Members' }]]);
    expect(out.shortlist).toBeNull();
    expect(out.hints?.[0]).toMatch(
      // The fake memory's hop lands on a screen the mock identifies differently, so the route reports a failure.
      /^Autopilot: .*one target \(Members › List: Invite\), so Rover picked it and tried to route there, but the route failed \(a known path that fails is itself suspicious\); you are on .+\.$/,
    );
    expect(renderToolOutput('act', out)).toMatch(/Hint: Autopilot:/);
    // Counted after the route's steps: it rides on the next step.
    expect(host.pendingCounterSnapshot).toMatchObject({ autopilot_steps: 1 });
  });

  it('leaves the choice to the brain with two targets, or when switched off', async () => {
    for (const [on, targets] of [
      [true, [target('t1'), target('t2')]],
      [false, [target('t1')]],
    ] as const) {
      const { host, picks } = make(on, [...targets]);
      const out = await exhaust(host);
      expect(picks).toHaveLength(0);
      expect(out.shortlist?.targets.length).toBe(targets.length);
      expect(out.hints).toBeUndefined();
    }
  });
});
