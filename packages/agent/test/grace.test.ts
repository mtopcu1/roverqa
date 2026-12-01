// The grace period after an act (docs/findings.md#slow-response-and-no-reaction): a fake screen that changes at a
// given time after the click, a fake clock that the session's sleep advances, and a mocked vision endpoint.

import { ActionFact, type JobAssignment, ReproAttempt, type ReproStep, type SubStep, type SuspectReport } from '@roverqa/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionHost } from '../src/host/session.js';
import { imageRefFor, perceptualHash } from '../src/image/png.js';
import type { ReplayDriver } from '../src/repro/replay.js';
import {
  hostBusy,
  LATE_REACTION,
  MISCLICK,
  NEITHER_CLICK,
  ReproRunner,
  responseReproduces,
  secondClickQuestion,
} from '../src/repro/runner.js';
import type { ActOptions, ActOutcome } from '../src/runtime/hands.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

// Timings here are exact on a fake clock: no baseline frame wait before acts (test/baseline.test.ts covers it).
vi.stubEnv('ROVERQA_BASELINE_MS', '0');

let vision: MockVision;
let area = 0;
beforeAll(async () => {
  vision = await new MockVision((req) => {
    if (req.prompt.includes('STRUCTURE'))
      return JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(++area), elements: ['Edit|button|main|high'] });
    if (req.prompt.includes('yes/no question')) return JSON.stringify({ answer: 'yes', explanation: 'it is' });
    return 'OK';
  }).start();
});
afterAll(() => vision.stop());

const tap = (rect: SubStep['rect'], durationMs = 5): SubStep => ({
  index: 0,
  kind: 'action',
  status: 'finished',
  started_at: '2026-11-25T12:00:00.000Z',
  duration_ms: durationMs,
  thought: null,
  output: null,
  yaml_flow: null,
  screenshot: null,
  observation_id: null,
  locate_prompt: 'Edit button',
  center: null,
  rect,
  action_type: 'Tap',
  typed_text: null,
  key_name: null,
  scroll: null,
  tokens: null,
  error: null,
});
const EDIT = { left: 100, top: 40, width: 96, height: 29 };

/** One act of the fake screen: frames that appear `at` ms after the act returns (none = the screen never changes). */
interface TimedAct {
  frames?: { at: number; shot: Buffer }[];
  rect?: SubStep['rect'];
  /** How long the act itself takes after its click (Midscene's own waits after an action), in fake-clock ms. */
  takes?: number;
}

/** Hands whose screen changes on a timeline (the fake clock), not at once like FakeHands. */
class TimedHands extends FakeHands {
  private timeline: { at: number; shot: Buffer }[] = [];
  constructor(
    start: Buffer,
    private readonly plan: TimedAct[],
    private readonly clock: { t: number },
  ) {
    super(start, []);
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    if (opts) this.actOpts.push(opts);
    const p = this.plan.shift() ?? {};
    this.clock.t += p.takes ?? 0;
    this.timeline = (p.frames ?? []).map((f) => ({ at: this.clock.t + f.at, shot: f.shot }));
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 5 + (p.takes ?? 0),
      mapped: {
        substeps: p.rect ? [tap(p.rect, 5 + (p.takes ?? 0))] : [],
        planShots: new Map(),
        tokens: { input: 0, output: 0, calls: 0 },
      },
    };
  }
  override async screenshot(): Promise<Buffer> {
    while (this.timeline.length && this.timeline[0]!.at <= this.clock.t) this.current = this.timeline.shift()!.shot;
    return this.current;
  }
}

function make(plan: TimedAct[], timeouts: { grace_ms?: number } = {}) {
  const clock = { t: 0 };
  const hands = new TimedHands(SCREENS.list, plan, clock);
  const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
  const host = new SessionHost(
    sessionContext({
      mode: 'discovery',
      timeouts: { act_ms: 10_000, settle_ms: 600, grace_ms: 3000, slow_response_ms: 1000, ...timeouts },
    }),
    hands,
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async (ms) => {
      clock.t += ms;
    },
    () => clock.t,
  );
  return { host, hands, link, clock };
}
const suspects = (link: FakeLink) => (link.of('finding.suspect') as { suspect: SuspectReport }[]).map((x) => x.suspect);
const report = (host: SessionHost) =>
  host.call('report_suspect', {
    title: 'Edit opens nothing',
    severity: 'S3',
    expected: 'the edit dialog opens',
    actual: 'nothing happens',
    steps: 'click Edit',
    symptom_check: 'Is the edit dialog still closed?',
    symptom_kind: 'static',
  });

describe('act loop: grace period', () => {
  it('a change by the first after-screenshot (300 ms) needs no grace period', async () => {
    const { host, hands, link } = make([{ frames: [{ at: 300, shot: SCREENS.dialog }], rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(1);
    expect(r.verification?.response).toMatchObject({ reaction: 'immediate', grace_used: false, response_ms: 600 });
    expect(host.pendingCounterSnapshot.grace_used).toBeUndefined();
    expect(suspects(link)).toHaveLength(0);
  });

  it('a change at 1500 ms: grace period, a Slow response suspect, no second click', async () => {
    const { host, hands, link } = make([{ frames: [{ at: 1500, shot: SCREENS.dialog }], rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(1);
    expect(r.verification).toMatchObject({ outcome: 'exit', verified: true, retried: false });
    // Checks every 250 ms from the end of the 600 ms settle: 850, 1100, 1350, 1600 → seen at 1600.
    expect(r.verification?.response).toMatchObject({ reaction: 'within_grace', grace_used: true, response_ms: 1600, grace_ms: 3000 });
    expect(r.verification?.note).toMatch(/^slow response: the screen changed 1600 ms/);
    const [s] = suspects(link);
    expect(s).toMatchObject({ kind: 'slow_response', severity: 'S4', timing: { element: 'click Edit', discovery: { response_ms: 1600 } } });
    expect(s!.title).toMatch(/^Slow response: "click Edit" took 1\.6 s/);
    expect(s!.gate?.symptom).toMatchObject({ answer: 'yes' });
    expect(s!.gate?.symptom?.explanation).toMatch(/^Measured: the first visible change came 1600 ms/);
    expect(s!.evidence.map((e) => e.caption)).toEqual([
      'Before the click',
      'After the click: no change yet',
      'First change after 1600 ms',
      'Step that led here',
    ]);
    for (const e of s!.evidence) if (e.kind === 'screenshot') expect(link.blobs.has(e.image.sha256)).toBe(true);
    // The act's after-screenshot is the first changed frame.
    expect(host.lastActVerification?.after?.png.equals(SCREENS.dialog)).toBe(true);
    // Once per element and screen per session.
    await host.call('act', { instruction: 'press Escape' });
    expect(suspects(link)).toHaveLength(1);
  });

  it('a response the act itself waited out is timed from the click, but raises no suspect on its own', async () => {
    // The click lands at once; the act returns 1200 ms later (Midscene waited for the network), when the dialog shows.
    const { host, link } = make([{ takes: 1200, frames: [{ at: 0, shot: SCREENS.dialog }], rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    // From the click to the first look: 1200 ms in the act, which already covers the 600 ms settle (one settle rule,
    // hands/: the first look comes settle_ms after the input; it was 1800 when the settle was added on top).
    expect(r.verification?.response).toMatchObject({ reaction: 'immediate', response_ms: 1200 });
    // An upper bound (the change came somewhere inside the act, e.g. while typing): recorded, never a suspect alone.
    expect(suspects(link)).toEqual([]);
  });

  it('a change at 800 ms: grace period used, below the threshold, no suspect', async () => {
    const { host, hands, link } = make([{ frames: [{ at: 800, shot: SCREENS.dialog }], rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(1);
    expect(r.verification?.response).toMatchObject({ reaction: 'within_grace', grace_used: true, response_ms: 850 });
    expect(r.verification?.note).toBe('the screen changed 850 ms after the action.');
    const step = (link.of('step') as { step: { result: { counters?: Record<string, number> } } }[]).at(-1)!.step;
    expect(step.result.counters).toMatchObject({ grace_used: 1, grace_changed: 1 });
    expect(suspects(link)).toHaveLength(0);
  });

  it('no change in the grace period, then the second click on the same element works: "ignores the first click"', async () => {
    const { host, hands, link, clock } = make([{ rect: EDIT }, { frames: [{ at: 0, shot: SCREENS.dialog }], rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(2);
    expect(hands.actOpts.map((o) => !!o.deepLocate)).toEqual([false, true]);
    expect(clock.t).toBeGreaterThanOrEqual(3000); // the second click came only after the grace period
    expect(r.verification).toMatchObject({
      retried: true,
      first_try_substeps: 1,
      response: { reaction: 'second_click', response_ms: null },
    });
    expect(r.verification?.note).toMatch(/^second click: the first click on this element changed nothing for 3000 ms/);
    expect(suspects(link)).toHaveLength(0); // the brain reports it
    await report(host);
    const [s] = suspects(link);
    expect(s!.kind).toBeUndefined(); // a bug, measured
    expect(s!.timing?.discovery.reaction).toBe('second_click');
    expect(s!.evidence.map((e) => e.caption)).toEqual([
      'Before the click',
      'After the click, waited 3000 ms: no change',
      'After the second click',
      'Step that led here (its screenshot is after the second click)',
    ]);
  });

  it('no change at all, also not after the second click: a No reaction suspect when the brain reports it', async () => {
    const { host, hands, link } = make([{ rect: EDIT }, { rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(2);
    expect(r.verification).toMatchObject({ outcome: 'inert', verified: false, first_try_substeps: 1, response: { reaction: 'none' } });
    expect(r.verification?.note).toMatch(/^no reaction: nothing changed for 3000 ms/);
    await report(host);
    const [s] = suspects(link);
    expect(s).toMatchObject({ kind: 'no_reaction', timing: { element: 'click Edit', discovery: { reaction: 'none', grace_ms: 3000 } } });
    expect(s!.evidence.map((e) => e.caption)).toContain('After the second click: still no change');
  });

  it('a retry that lands elsewhere is a missed first click, not an app bug', async () => {
    const { host } = make([{ rect: EDIT }, { rect: { left: 250, top: 150, width: 40, height: 16 } }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(r.verification?.response?.reaction).toBe('retry_elsewhere');
    expect(r.verification?.first_try_substeps ?? null).toBeNull();
    expect(host.lastActVerification?.firstTry).toBeUndefined();
  });

  it('an act that may be invisible (Escape) is neither timed nor retried', async () => {
    const { host, hands, clock } = make([{}]);
    await host.call('look', {});
    const t0 = clock.t;
    const r = await host.call('act', { instruction: 'press Escape' });
    expect(hands.acts).toHaveLength(1);
    expect(clock.t - t0).toBe(600); // the settle only
    expect(r.verification).toMatchObject({ outcome: 'inert', verified: null });
    expect(r.verification?.response).toBeUndefined();
    expect(host.pendingCounterSnapshot.grace_used).toBeUndefined();
  });

  it('the gate checks the frame at the END of the grace period, not the first after-screenshot', async () => {
    // Below-threshold noise at 2000 ms makes the end-of-grace frame distinguishable from the 600 ms one.
    const { host, link } = make([{ frames: [{ at: 2000, shot: SCREENS.listNoise }], rect: EDIT }, { rect: EDIT }]);
    await host.call('look', {});
    await host.call('act', { instruction: 'click Edit' });
    const end = imageRefFor(SCREENS.listNoise);
    expect(host.lastActVerification?.firstTry?.ref.sha256).toBe(end.sha256);
    expect(host.lastActVerification?.firstTry?.ref.sha256).not.toBe(imageRefFor(SCREENS.list).sha256);
    await report(host);
    const [s] = suspects(link);
    expect(s!.gate?.symptom?.image.sha256).toBe(end.sha256);
    expect(link.blobs.has(end.sha256)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------ repro measurement

const trigger: ReproStep = {
  instruction: 'click Edit',
  transition_id: null,
  expected_screen_id: null,
  trigger: true,
  actions: [{ action_type: 'Tap', center: [140, 50], text: null, key: null, scroll: null, locate_prompt: 'Edit' }],
  expected_phash: null,
  // The proof that the replay is on the trigger's screen.
  from_screen: { screen_id: null, name: 'List', phash: perceptualHash(SCREENS.list) },
};

/** A fresh app whose dialog opens `delay` ms after the tap (null = never). Counts the clicks. */
class SlowDriver extends FakeHands implements ReplayDriver {
  private opensAt: number | null = null;
  clicks = 0;
  constructor(
    private readonly delay: number | null,
    protected readonly clock: { t: number },
  ) {
    super(SCREENS.list, []);
    this.locations = [{ match: 'Edit', rect: { left: 130, top: 40, width: 20, height: 20 } }];
  }
  async perform(): Promise<void> {
    this.clicks++;
    if (this.delay !== null) this.opensAt = this.clock.t + this.delay;
  }
  override async screenshot(): Promise<Buffer> {
    if (this.opensAt !== null && this.clock.t >= this.opensAt) this.current = SCREENS.dialog;
    return this.current;
  }
}

/** A fresh app with the planted second-click bug: `ignored` first clicks do nothing; the next opens the dialog at once. */
class SecondClickDriver extends SlowDriver {
  constructor(
    private readonly ignored: number,
    c: { t: number },
  ) {
    super(null, c);
  }
  override async perform(): Promise<void> {
    this.clicks++;
    if (this.clicks > this.ignored) this.current = SCREENS.dialog;
  }
}

/** A slow toggle: the first click takes effect just after the grace period, before a second click would come. */
class LateToggleDriver extends SlowDriver {
  private atGrace = 0;
  constructor(c: { t: number }) {
    super(null, c);
  }
  override async screenshot(): Promise<Buffer> {
    // The first frame at the end of the grace period is unchanged; the next one (before a second click) is toggled.
    if (this.clicks && this.clock.t >= 3000 && ++this.atGrace > 1) this.current = SCREENS.dialog;
    return this.current;
  }
}

/** Vision answers for the repro checks, in order (default "yes"); every call is counted. */
let answers: ('yes' | 'no')[] = [];
let reproVision: MockVision;
beforeAll(async () => {
  reproVision = await new MockVision(() => JSON.stringify({ answer: answers.shift() ?? 'yes', explanation: 'checked' })).start();
});
afterAll(() => reproVision.stop());

function repro(
  kind: 'slow_response' | 'no_reaction' | 'first_click',
  delays: (number | null)[],
  drivers?: ((c: { t: number }) => SlowDriver)[],
  opts: { step?: Partial<ReproStep>; load?: number; maxLoad?: number } = {},
) {
  const clock = { t: 0 };
  const link = new FakeLink();
  const a = assignment('http://127.0.0.1:9/v1');
  const asg: JobAssignment = {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: {
      finding_id: 'fnd_test0001',
      path: [{ ...trigger, ...opts.step }],
      symptom_check: 'Did the screen take longer than 1000 ms to react to "click Edit"?',
      crop_hint: null,
      attempts: 3,
      purpose: 'confirm',
      hypothesis_id: null,
      reset: { url: null, command: null },
      title: 't',
      expected: 'the edit dialog opens',
      actual: 'a',
      reported_steps: 's',
      response_check: {
        kind,
        grace_ms: 3000,
        check_ms: 250,
        slow_response_ms: 1000,
        ...(opts.maxLoad !== undefined ? { max_host_load: opts.maxLoad } : {}),
      },
    },
  };
  const made: SlowDriver[] = [];
  const asked = reproVision.requests.length;
  const runner = new ReproRunner({
    assignment: asg,
    link,
    agentId: 'agt_mock0001',
    vision: new VisionClient(visionEndpoint(reproVision.url)),
    makeHands: async () => {
      const d = drivers?.shift()?.(clock) ?? new SlowDriver(delays.shift() ?? null, clock);
      made.push(d);
      return d;
    },
    resetApp: async () => {},
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    hostLoad: () => opts.load ?? 0.2,
  });
  const attempts = () => (link.of('repro.result') as { attempt: unknown }[]).map((x) => ReproAttempt.parse(x.attempt));
  return { runner, link, attempts, clicks: () => made.map((d) => d.clicks), calls: () => reproVision.requests.length - asked };
}

describe('repro: timing findings are measured again', () => {
  beforeEach(() => {
    answers = [];
  });

  it('slow response: reproduced when slow (or never) in at least 2 of 3 replays; times and host load stored per replay', async () => {
    const t = repro('slow_response', [1500, 400, null]);
    const r = await t.runner.run();
    expect(r.detail).toBe('2/3 attempts reproduced');
    expect(t.attempts().map((x) => [x.outcome, x.response?.response_ms, x.response?.host_load])).toEqual([
      ['reproduced', 1500, 0.2],
      ['not_reproduced', 500, 0.2],
      ['reproduced', null, 0.2],
    ]);
    // A late change needs no vision call; "never changed" needs the element to look enabled (one call).
    expect(t.calls()).toBe(1);
    expect(t.attempts()[2]!.vision_check?.answer).toBe('yes');
  });

  it("a measured trigger's action fact takes its first reaction from the measurement, before any second click", async () => {
    /** A contract-sized browser (320×240 at least), so the facts are kept. */
    class Wide extends SlowDriver {
      override readonly viewport = { width: 1280, height: 720 };
    }
    const t = repro('slow_response', [], [(c) => new Wide(1500, c), (c) => new Wide(null, c), (c) => new Wide(400, c)]);
    await t.runner.run();
    const facts = (t.link.of('action.fact') as { fact: unknown }[]).map((x) => ActionFact.parse(x.fact));
    const ms = (f: ActionFact, at: string | null) => (at === null ? null : Date.parse(at) - Date.parse(f.timestamps.acted_at));
    expect(facts.map((f) => [f.source, f.seq, ms(f, f.timestamps.first_reaction_at), f.settle, f.outcome])).toEqual([
      ['replay', 1, 1500, 'settled', 'exit'],
      ['replay', 1, null, 'no_reaction', 'inert'],
      ['replay', 1, 500, 'settled', 'exit'],
    ]);
  });

  it('a single slow replay is not enough', async () => {
    const r = await repro('slow_response', [1800, 300, 600]).runner.run();
    expect(r.detail).toBe('1/3 attempts reproduced');
  });

  it('no reaction: reproduced when nothing changes within the grace period and the element looks enabled', async () => {
    const t = repro('no_reaction', [null, null, 2000]);
    const r = await t.runner.run();
    expect(r.detail).toBe('2/3 attempts reproduced');
    expect(t.attempts().map((x) => x.response?.response_ms)).toEqual([null, null, 2000]);
    expect(t.attempts()[0]!.response?.proof).toEqual({ screen: true, located: true });
    expect(t.calls()).toBe(2);
  });

  it('responseReproduces: the threshold counts as slow; first click needs the first ignored and the second to work', () => {
    const c = { grace_ms: 3000, check_ms: 250, slow_response_ms: 1000 };
    expect(responseReproduces({ ...c, kind: 'slow_response' }, { response_ms: 1000 })).toBe(true);
    expect(responseReproduces({ ...c, kind: 'slow_response' }, { response_ms: 999 })).toBe(false);
    expect(responseReproduces({ ...c, kind: 'no_reaction' }, { response_ms: 250 })).toBe(false);
    const first = { ...c, kind: 'first_click' as const };
    expect(responseReproduces(first, { response_ms: null, second_click_ms: 0 })).toBe(true);
    expect(responseReproduces(first, { response_ms: 250 })).toBe(false);
    expect(responseReproduces(first, { response_ms: null, second_click_ms: null })).toBeNull();
  });

  it('second click (regression): the first click is ignored, the replay clicks the re-located element again; 3/3', async () => {
    const bug = (c: { t: number }) => new SecondClickDriver(1, c);
    const t = repro('first_click', [], [bug, bug, bug]);
    const r = await t.runner.run();
    expect(r.detail).toBe('3/3 attempts reproduced');
    expect(t.attempts().map((x) => [x.response?.response_ms, x.response?.second_click_ms])).toEqual([
      [null, 0],
      [null, 0],
      [null, 0],
    ]);
    expect(t.clicks()).toEqual([2, 2, 2]);
    // Each second click is confirmed by vision: before the first click vs after the second, the expected result.
    expect(t.calls()).toBe(3);
    expect(t.attempts()[0]!.vision_check).toMatchObject({ kind: 'change', answer: 'yes' });
    expect(secondClickQuestion('Edit', 'the edit dialog opens')).toMatch(/expected result \(the edit dialog opens\)/);
  });

  it('second click: a first click that works is not reproduced (no second click); a dead element is inconclusive', async () => {
    const t = repro('first_click', [], [(c) => new SecondClickDriver(0, c), (c) => new SecondClickDriver(5, c)]);
    (t.runner as unknown as { plan: { attempts: number } }).plan.attempts = 2;
    await t.runner.run();
    expect(t.attempts().map((x) => [x.outcome, x.response?.response_ms, x.response?.second_click_ms])).toEqual([
      ['not_reproduced', 0, undefined],
      ['inconclusive', null, null],
    ]);
    expect(t.attempts()[1]!.reason).toBe(NEITHER_CLICK);
  });

  it('A: a click on dead space (screen or element not proven) is never confirmed, and gets no second click', async () => {
    // No recorded trigger screen: "no change" may be the wrong screen.
    const noScreen = repro('first_click', [], [(c) => new SecondClickDriver(1, c)], { step: { from_screen: null } });
    (noScreen.runner as unknown as { plan: { attempts: number } }).plan.attempts = 1;
    await noScreen.runner.run();
    expect(noScreen.attempts()[0]).toMatchObject({ outcome: 'inconclusive', reason: MISCLICK, response: { proof: { screen: false } } });
    expect(noScreen.clicks()).toEqual([1]);
    // An AI step (no content description to locate): the element is not proven either.
    const t = repro('no_reaction', [null], undefined, { step: { actions: [] } });
    (t.runner as unknown as { plan: { attempts: number } }).plan.attempts = 1;
    await t.runner.run();
    expect(t.attempts()[0]).toMatchObject({ outcome: 'inconclusive', reason: MISCLICK, response: { proof: { located: false } } });
    expect(t.calls()).toBe(0);
  });

  it('A: no reaction on an element that looks disabled is inconclusive (a conflict on the same replay)', async () => {
    answers = ['no'];
    const t = repro('no_reaction', [null]);
    (t.runner as unknown as { plan: { attempts: number } }).plan.attempts = 1;
    await t.runner.run();
    const [x] = t.attempts();
    expect(x).toMatchObject({ outcome: 'inconclusive', vision_check: { answer: 'no' } });
    expect(x!.response?.conflict).toMatch(/looks disabled/);
  });

  it('A: a second click that changes the screen, but not into the expected result, is inconclusive', async () => {
    answers = ['no'];
    const t = repro('first_click', [], [(c) => new SecondClickDriver(1, c)]);
    (t.runner as unknown as { plan: { attempts: number } }).plan.attempts = 1;
    await t.runner.run();
    expect(t.attempts()[0]!.outcome).toBe('inconclusive');
    expect(t.attempts()[0]!.response?.conflict).toMatch(/not into the expected result/);
  });

  it('B: a slow toggle (changed after the grace period) gets no second click; a slow response is recorded', async () => {
    const t = repro('first_click', [], [(c) => new LateToggleDriver(c)]);
    (t.runner as unknown as { plan: { attempts: number } }).plan.attempts = 1;
    await t.runner.run();
    const [x] = t.attempts();
    expect(t.clicks()).toEqual([1]);
    expect(x).toMatchObject({ outcome: 'not_reproduced', reason: LATE_REACTION });
    expect(x!.response?.response_ms).toBeGreaterThan(3000);
    expect(x!.response?.second_click_ms).toBeUndefined();
    expect(t.calls()).toBe(0);
  });

  it('an AI-step trigger that reacts slowly is never "not reproduced"; its time counts from the click', async () => {
    /** No recorded actions: the trigger runs as an AI step whose act returns once the dialog is there, 1500 ms on. */
    class AiStepDriver extends SlowDriver {
      override async act(instruction: string): Promise<ActOutcome> {
        this.acts.push(instruction);
        this.clicks++;
        this.clock.t += 1500;
        this.current = SCREENS.dialog;
        return {
          status: 'ok',
          summary: null,
          error: null,
          ms: 1500,
          mapped: { substeps: [tap(null, 1500)], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
        };
      }
    }
    const t = repro('slow_response', [], [(c) => new AiStepDriver(null, c)], { step: { actions: [] } });
    (t.runner as unknown as { plan: { attempts: number } }).plan.attempts = 1;
    await t.runner.run();
    const [x] = t.attempts();
    expect(x!.outcome).not.toBe('not_reproduced');
    expect(x!.response?.response_ms).toBe(1500);
  });

  it('E: a reproduction measured on a busy host is not counted ("host busy"); the load is stored', async () => {
    const bug = (c: { t: number }) => new SecondClickDriver(1, c);
    const busy = repro('first_click', [], [bug, bug, bug], { load: 2.5, maxLoad: 1 });
    const r = await busy.runner.run();
    expect(r.detail).toBe('0/3 attempts reproduced');
    expect(busy.attempts().map((x) => [x.outcome, x.reason, x.response?.host_load])).toEqual(
      Array(3).fill(['inconclusive', hostBusy(2.5), 2.5]),
    );
    // Control reads the flag, not the reason text.
    expect(busy.attempts().map((x) => x.response?.host_busy)).toEqual([true, true, true]);
    const calm = repro('slow_response', [1500, 1500, 1500], undefined, { load: 0.4, maxLoad: 1 });
    expect((await calm.runner.run()).detail).toBe('3/3 attempts reproduced');
  });
});
