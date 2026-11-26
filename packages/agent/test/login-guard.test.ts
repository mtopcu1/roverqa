// Credentials are typed only into the sign-in form. A route that starts at the sign-in screen must not be replayed
// from another screen (it typed the password into a settings field), and no act types a credential off the form.
import type { Step } from '@roverqa/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { VisionClient } from '../src/vision/client.js';
import { describesLogin } from '../src/vision/login.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

const SECRETS = { ...CANNED_DESCRIPTION, app_area: 'Settings', screen_kind: 'settings', title: 'Secrets', nav_selected: 'Secrets' };
const SIGN_IN = { ...CANNED_DESCRIPTION, app_area: 'Sign in', screen_kind: 'auth', title: 'Sign in', nav_selected: null };

let described: object = SECRETS;
let loginAnswer: 'yes' | 'no' = 'no';
let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision((req) => {
    if (req.prompt.includes('STRUCTURE')) return JSON.stringify(described);
    if (req.prompt.includes('yes/no question'))
      return JSON.stringify({ answer: loginAnswer, explanation: loginAnswer === 'yes' ? 'A sign-in form.' : 'A secrets form.' });
    return 'OK';
  }).start();
});
afterAll(() => vision.stop());
beforeEach(() => {
  described = SECRETS;
  loginAnswer = 'no';
});

const CRED_HOP = 'Type {{cred:demo-user}} into Password and press Enter';
const credInput = [{ action_type: 'Input', center: [5, 5], text: '{{cred:demo-user}}', locate_prompt: 'the Value field' }];

function make(route: (p: { from_screen_id: string | null }) => unknown, script = [{ after: SCREENS.detail }]) {
  const link = new FakeLink({ 'screen.identify': memoryMatcher().identify, 'memory.route': route as (p: unknown) => unknown });
  const hands = new FakeHands(SCREENS.list, script);
  const host = new SessionHost(sessionContext(), hands, new VisionClient(visionEndpoint(vision.url)), link, async () => {});
  return { host, hands, link };
}

const typedAnything = (hands: FakeHands) => hands.acts.length + hands.replays.length;

describe('route_to never replays a path that starts somewhere else', () => {
  it('refuses a from-start route (the sign-in hop) while signed in on another screen', async () => {
    const { host, hands, link } = make((p) => ({
      from_start: true,
      path: [
        {
          transition_id: 'trn_signin01',
          from_screen_id: 'scr_signin01',
          to_screen_id: 'scr_target01',
          action: CRED_HOP,
          replay: credInput,
        },
      ],
      echo: p,
    }));
    await host.call('look', {});
    const r = await host.call('route_to', { screen_id: 'scr_target01' });
    expect(r.outcome).toBe('no_path');
    expect(typedAnything(hands)).toBe(0);
    expect(link.of('route.edge_broken')).toEqual([]);
  });

  it('refuses a route whose first hop starts on another screen than the current one', async () => {
    const { host, hands } = make(() => ({
      from_start: false,
      path: [
        { transition_id: 'trn_other001', from_screen_id: 'scr_elsewher', to_screen_id: 'scr_target01', action: 'tap "Save"', replay: [] },
      ],
    }));
    await host.call('look', {});
    const r = await host.call('route_to', { screen_id: 'scr_target01' });
    expect(r.outcome).toBe('no_path');
    expect(typedAnything(hands)).toBe(0);
  });

  it('does not replay a hop that types a credential off the sign-in form, and reports no broken edge', async () => {
    const { host, hands, link } = make((p) => ({
      from_start: false,
      path: [
        {
          transition_id: 'trn_cred0001',
          from_screen_id: p.from_screen_id,
          to_screen_id: 'scr_target01',
          action: CRED_HOP,
          replay: credInput,
        },
      ],
    }));
    await host.call('look', {});
    const r = await host.call('route_to', { screen_id: 'scr_target01' });
    expect(r.outcome).toBe('failed');
    expect(typedAnything(hands)).toBe(0);
    expect(link.of('route.edge_broken')).toEqual([]);
  });
});

describe('act types a credential only on the sign-in form', () => {
  it('refuses on a settings screen, before typing anything', async () => {
    const { host, hands, link } = make(() => null);
    await host.call('look', {});
    const out = await host.call('act', { instruction: 'type {{cred:demo-user}} into the Value field' });
    expect(out.status).toBe('failed');
    expect(out.rejected).toMatch(/not the sign-in form/);
    expect(typedAnything(hands)).toBe(0);
    expect(JSON.stringify(link.durable)).not.toContain('s3cret-pass');
  });

  it('refuses when nothing is described yet and the screen is not the sign-in form', async () => {
    const { host, hands } = make(() => null);
    const out = await host.call('act', { instruction: 'type {{cred:demo-user}} into the Value field' });
    expect(out.rejected).toMatch(/not the sign-in form/);
    expect(typedAnything(hands)).toBe(0);
  });

  it('types on a screen described as the sign-in form', async () => {
    described = SIGN_IN;
    const { host, hands } = make(() => null);
    await host.call('look', {});
    await host.call('act', { instruction: 'type {{cred:demo-user}} into Password' });
    expect(hands.acts[0]).toBe('type s3cret-pass into Password');
  });

  it('types when the description missed it but the screen is the sign-in form', async () => {
    loginAnswer = 'yes';
    const { host, hands, link } = make(() => null);
    await host.call('look', {});
    await host.call('act', { instruction: 'type {{cred:demo-user}} into Password' });
    expect(hands.acts[0]).toBe('type s3cret-pass into Password');
    // The check's cost is recorded.
    const steps = (link.of('step') as { step: Step }[]).map((s) => s.step);
    expect(steps.at(-1)!.vision_tokens.calls).toBeGreaterThan(0);
  });

  it('acts without a credential are not checked', async () => {
    const { host, hands } = make(() => null);
    await host.call('look', {});
    const before = vision.requests.length;
    await host.call('act', { instruction: 'open the first secret' });
    expect(hands.acts).toEqual(['open the first secret']);
    expect(vision.requests.slice(before).some((r) => r.prompt.includes('sign-in'))).toBe(false);
  });
});

describe('describesLogin', () => {
  it('knows the sign-in screen by kind or name, not other forms', () => {
    expect(describesLogin(SIGN_IN as never)).toBe(true);
    expect(describesLogin({ ...SECRETS, title: 'Log in to continue', screen_kind: 'form' } as never)).toBe(true);
    expect(describesLogin(SECRETS as never)).toBe(false);
    expect(describesLogin({ ...SECRETS, title: 'Change password', screen_kind: 'form' } as never)).toBe(false);
  });
});
