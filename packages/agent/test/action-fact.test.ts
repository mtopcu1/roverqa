// The C2 action fact (hands/fact.ts): one per act, built by the hands and sent by discovery as the durable
// `action.fact` frame right after the act's `step`. A fake screen on a fake clock and a mocked vision endpoint.
import { ActionFact, type SubStep } from '@roverqa/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { actionFact, type FactSink, factAction, type Settled } from '../src/hands/index.js';
import { SessionHost } from '../src/host/session.js';
import { imageRefFor } from '../src/image/png.js';
import type { ActOptions, ActOutcome } from '../src/runtime/hands.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
let area = 0;
beforeAll(async () => {
  vision = await new MockVision((req) =>
    req.prompt.includes('STRUCTURE')
      ? JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(++area), elements: ['Edit|button|main|high'] })
      : JSON.stringify({ answer: 'yes', explanation: 'it is' }),
  ).start();
});
afterAll(() => vision.stop());
afterEach(() => vi.unstubAllEnvs());

const sub = (over: Partial<SubStep>): SubStep => ({
  index: 0,
  kind: 'action',
  status: 'finished',
  started_at: '2026-11-25T12:00:00.000Z',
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
});
const EDIT = sub({
  locate_prompt: 'Edit button',
  center: [148, 54],
  rect: { left: 100, top: 40, width: 96, height: 29 },
  action_type: 'Tap',
});

/** The screen shows the dialog's frame at 300 ms after each click and its content at 700 ms, then stays. */
class TwoPart extends FakeHands {
  private timeline: { at: number; shot: Buffer }[] = [];
  constructor(
    private readonly clock: { t: number },
    override readonly viewport: { width: number; height: number },
  ) {
    super(SCREENS.list, []);
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    if (opts) this.actOpts.push(opts);
    const next = this.current === SCREENS.list ? [SCREENS.detail, SCREENS.dialog] : [SCREENS.listNoise, SCREENS.list];
    this.timeline = [
      { at: this.clock.t + 300, shot: next[0]! },
      { at: this.clock.t + 700, shot: next[1]! },
    ];
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 5,
      mapped: { substeps: [EDIT], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
    };
  }
  override async screenshot(): Promise<Buffer> {
    while (this.timeline.length && this.timeline[0]!.at <= this.clock.t) this.current = this.timeline.shift()!.shot;
    return this.current;
  }
}

/** A link that keeps control log lines too. */
class LoggingLink extends FakeLink {
  readonly logs: string[] = [];
  sendLog(_level: string, message: string): void {
    this.logs.push(message);
  }
}

function session(viewport = { width: 1280, height: 720 }, app?: (clock: { t: number }) => FakeHands) {
  const clock = { t: Date.parse('2026-12-01T10:00:00.000Z') };
  const link = new LoggingLink({ 'screen.identify': memoryMatcher().identify });
  const ctx = sessionContext({ mode: 'discovery', timeouts: { act_ms: 10_000, settle_ms: 600, grace_ms: 3000, slow_response_ms: 1000 } });
  const host = new SessionHost(
    ctx,
    app?.(clock) ?? new TwoPart(clock, viewport),
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async (ms) => {
      clock.t += ms;
    },
    () => clock.t,
  );
  return { host, link, ctx };
}

describe('discovery sends an action fact per act', () => {
  it('right after its step, valid by the contract, numbered per session, measured with the settle', async () => {
    const { host, link, ctx } = session();
    await host.call('look', {});
    await host.call('act', { instruction: 'click Edit' });
    await host.call('act', { instruction: 'click Edit' });
    const types = link.durable.map((d) => d.type).filter((t) => t === 'step' || t === 'action.fact');
    expect(types).toEqual(['step', 'step', 'action.fact', 'step', 'action.fact']);
    const steps = link.of('step') as { step: { id: string } }[];
    const facts = (link.of('action.fact') as { fact: unknown }[]).map((x) => ActionFact.parse(x.fact));
    expect(facts.map((f) => [f.seq, f.step_id])).toEqual([
      [1, steps[1]!.step.id],
      [2, steps[2]!.step.id],
    ]);
    const [f] = facts;
    expect(f).toMatchObject({
      project_id: ctx.projectId,
      job_id: ctx.jobId,
      session_id: ctx.sessionId,
      source: 'discovery',
      act_status: 'ok',
      outcome: 'exit',
      settle: 'settled',
      action: { kind: 'click', instruction: 'click Edit', target: 'Edit button', credential_refs: [] },
      located: { prompt: 'Edit button', center: [148, 54], refined: false },
      measure: { settle_ms: 600, grace_ms: 3000, check_ms: 250 },
      // The run's build of the app.
      environment: { app_version: ctx.buildId },
    });
    expect(ctx.buildId).toBeTruthy();
    // The first look at 600 ms already shows the change; the content lands at 700 ms; still for 500 ms after that.
    const t = (iso: string | null) => (iso ? Date.parse(iso) - Date.parse(f!.timestamps.acted_at) : null);
    expect([t(f!.timestamps.first_reaction_at), t(f!.timestamps.settled_at)]).toEqual([600, 850]);
    // The after frame is the settled one, stored as a blob.
    expect(f!.after!.sha256).toBe(imageRefFor(SCREENS.dialog).sha256);
    expect(link.blobs.has(f!.after!.sha256)).toBe(true);
    expect(f!.before_observation_id).toEqual(expect.stringMatching(/^obs_/));
  });
});

/** An app whose screen doesn't change, with a counter in the corner that moves on its own every 200 ms. */
class Ticking extends FakeHands {
  constructor(
    private readonly clock: { t: number },
    override readonly viewport = { width: 1280, height: 720 },
  ) {
    super(SCREENS.list, []);
  }
  override async screenshot(): Promise<Buffer> {
    return Math.floor(this.clock.t / 200) % 2 ? SCREENS.listNoise : SCREENS.list;
  }
}

describe('the baseline frame', () => {
  const facts = (link: FakeLink) => (link.of('action.fact') as { fact: unknown }[]).map((x) => ActionFact.parse(x.fact));

  it('comes with the first act on each newly reached screen, 300 ms before the before frame, stored', async () => {
    const { host, link } = session();
    await host.call('look', {});
    await host.call('act', { instruction: 'click Edit' });
    await host.call('act', { instruction: 'click Edit' });
    const f = facts(link);
    // The list, then the dialog: each act starts on a screen the last act didn't start on.
    expect(f.map((x) => x.baseline?.delay_ms)).toEqual([300, 300]);
    for (const x of f) expect(link.blobs.has(x.baseline!.image.sha256)).toBe(true);
    expect(f[1]!.baseline!.image.sha256).toBe(imageRefFor(SCREENS.dialog).sha256);
  });

  it('not again on the same screen; frames that differ show what moves on its own', async () => {
    const { host, link } = session(undefined, (clock) => new Ticking(clock));
    await host.call('look', {});
    await host.call('act', { instruction: 'click Edit' });
    await host.call('act', { instruction: 'click Edit' });
    const f = facts(link);
    expect(f).toHaveLength(2);
    expect(f[0]!.baseline?.delay_ms).toBe(300);
    expect(f[0]!.baseline!.image.sha256).not.toBe(f[0]!.before.sha256);
    expect(f[1]!.baseline).toBeUndefined();
  });

  it('ROVERQA_BASELINE_MS=0 turns it off', async () => {
    vi.stubEnv('ROVERQA_BASELINE_MS', '0');
    const { host, link } = session();
    await host.call('look', {});
    await host.call('act', { instruction: 'click Edit' });
    expect(facts(link)[0]!.baseline).toBeUndefined();
  });
});

describe('a fact that breaks the contract', () => {
  it('is dropped and logged to control; the act goes on', async () => {
    // A 320×180 browser is below the contract's smallest viewport (320×240).
    const { host, link } = session({ width: 320, height: 180 });
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(r.status).toBe('ok');
    expect(link.of('action.fact')).toEqual([]);
    expect(link.logs).toEqual([expect.stringMatching(/^action fact dropped: .*height/s)]);
  });
});

describe('the fact builder', () => {
  const sink: FactSink = {
    context: { project_id: 'prj_test0001', job_id: 'job_test0001', session_id: 'ses_test0001', source: 'discovery' },
    send: () => {},
  };
  const ref = imageRefFor(SCREENS.list);
  const settle: Settled = { result: 'no_reaction', firstReactionMs: null, settledMs: 0, frame: { png: SCREENS.list, ref }, quietMs: 500 };
  const input = {
    stepId: null,
    instruction: 'x',
    browser: null,
    substeps: [],
    status: 'ok' as const,
    zero: 0,
    before: ref,
    after: ref,
    settle,
    outcome: 'inert' as const,
    refined: false,
    measure: { settle_ms: 0, grace_ms: 3000, check_ms: 250 },
    viewport: { width: 1280, height: 720 },
    hostLoad: 0.1,
  };

  it('types credential references only, and lists them', () => {
    const a = factAction('type the password', null, [
      sub({ action_type: 'Input', locate_prompt: 'Password', typed_text: 'x{{cred:admin}}' }),
    ]);
    expect(a).toMatchObject({ kind: 'type', target: 'Password', input: { text: 'x{{cred:admin}}' }, credential_refs: ['admin'] });
  });

  it('an Input that names no field types into the field the act clicked first', () => {
    const email = sub({ action_type: 'Tap', locate_prompt: 'Email input field', center: [637, 334], rect: null });
    const typed = sub({ index: 1, action_type: 'Input', typed_text: '{{cred:email}}' });
    expect(factAction('type the email', null, [email, typed])).toMatchObject({ kind: 'type', target: 'Email input field' });
    const f = actionFact(sink, 1, { ...input, substeps: [email, typed] });
    expect(f.action.kind).toBe('type');
    expect(f.located).toEqual({ prompt: 'Email input field', center: [637, 334], rect: null, refined: false });
    // No click before it: still no target.
    expect(factAction('type', null, [typed]).target).toBeNull();
  });

  it('browser actions, keys and unknown actions', () => {
    expect(factAction('go back', 'back', []).kind).toBe('browser_back');
    expect(factAction('press Enter', null, [sub({ action_type: 'KeyboardPress', key_name: 'Enter' })]).input.key).toBe('Enter');
    expect(factAction('do it', null, [sub({ action_type: 'Assert' })]).kind).toBe('other');
  });

  it('a failed act has no after frame and no outcome', () => {
    const f = actionFact(sink, 1, { ...input, status: 'failed' });
    expect([f.act_status, f.after, f.outcome, f.timestamps.settled_at]).toEqual(['failed', null, null, null]);
  });

  it('refuses a fact that breaks the contract (a reaction before the act)', () => {
    expect(() => actionFact(sink, 1, { ...input, settle: { ...settle, result: 'settled', firstReactionMs: -5 } })).toThrow();
  });
});
