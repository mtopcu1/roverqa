// The agent's own screen key (control offline, no map id): two descriptions the map treats as one screen are one
// screen for the agent too. The key compares the identity key in the map's bucket form (shared/src/identity.ts).
import { describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { CANNED_DESCRIPTION, MockVision, type VisionRequest } from './helpers/mock-vision.js';

/** Describes each screen with the next area name; answers every yes/no question with "yes". */
async function describer(areas: string[]) {
  let n = 0;
  return new MockVision((req: VisionRequest) => {
    if (req.prompt.includes('STRUCTURE')) {
      const app_area = areas[Math.min(n++, areas.length - 1)];
      return JSON.stringify({ ...CANNED_DESCRIPTION, app_area, nav_selected: app_area, title: app_area });
    }
    if (req.prompt.includes('yes/no question')) return JSON.stringify({ answer: 'yes', explanation: 'it is' });
    return 'OK';
  }).start();
}

async function actOutcome(before: string, after: string) {
  const vision = await describer([before, after]);
  try {
    // No `screen.identify`: control is offline, so the agent keys screens itself.
    const host = new SessionHost(
      sessionContext({ mode: 'discovery' }),
      new FakeHands(SCREENS.list, [{ after: SCREENS.detail }]),
      new VisionClient(visionEndpoint(vision.url)),
      new FakeLink(),
      async () => {},
    );
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click the row title link' });
    expect(r.screen.location.screen_id).toBeNull();
    return r.verification?.outcome;
  } finally {
    await vision.stop();
  }
}

describe('screen key without a map id', () => {
  it.each([
    ['Tasks', 'Task'],
    ['Activities', 'Activity'],
    ['Login', 'Sign in'],
  ])('"%s" and "%s" are the same screen: the change stays local', async (before, after) => {
    expect(await actOutcome(before, after)).toBe('local');
  });

  it('a different area is another screen', async () => {
    expect(await actOutcome('Tasks', 'Settings')).toBe('exit');
  });
});
