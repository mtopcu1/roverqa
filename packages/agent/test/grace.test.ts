// The grace period after an act (docs/findings.md#slow-response-and-no-reaction): a fake screen that changes at a
// given time after the click, a fake clock that the session's sleep advances, and a mocked vision endpoint.

import type { SubStep } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActOptions, ActOutcome } from '../src/hands/port.js';
import { SessionHost } from '../src/host/session.js';
import { imageRefFor } from '../src/image/png.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, reportsOf, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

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
      appInstance: 'inst_test0001',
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
const suspects = reportsOf;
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

  it('a change at 1500 ms: grace period, a Slow response report with the time measured, no second click', async () => {
    const { host, hands, link } = make([{ frames: [{ at: 1500, shot: SCREENS.dialog }], rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(1);
    expect(r.verification).toMatchObject({ outcome: 'exit', verified: true, retried: false });
    // Checks every 250 ms from the end of the 600 ms settle: 850, 1100, 1350, 1600 → seen at 1600.
    expect(r.verification?.response).toMatchObject({ reaction: 'within_grace', grace_used: true, response_ms: 1600, grace_ms: 3000 });
    expect(r.verification?.note).toMatch(/^slow response: the screen changed 1600 ms/);
    // Rover's own report: the time it measured, as a timing measurement over the frame before and the first changed one.
    const [s] = suspects(link);
    expect(s!.said.what).toMatch(/^The first visible change came 1600 ms after "click Edit"/);
    expect(s!.said.expected).toBe('The screen reacts within 1000 ms.');
    expect(s!.measurements).toHaveLength(1);
    const [m] = s!.measurements;
    expect(m).toMatchObject({ instrument: 'timing', answer: { known: true, value: { value: 1600 } } });
    expect(m!.frames).toEqual([imageRefFor(SCREENS.list).sha256, imageRefFor(SCREENS.dialog).sha256]);
    for (const f of m!.frames) expect(link.blobs.has(f)).toBe(true);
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
    // The brain's report: its words, and the answer to its one question. What was measured is on the step.
    const [s] = suspects(link);
    expect(s!.said).toEqual({ what: 'nothing happens', expected: 'the edit dialog opens' });
    expect(s!.measurements.map((m) => [m.instrument, m.answer.known && m.answer.value])).toEqual([['vision_question', 'yes']]);
  });

  it('no change at all, also not after the second click: a No reaction report when the brain reports it', async () => {
    const { host, hands, link } = make([{ rect: EDIT }, { rect: EDIT }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click Edit' });
    expect(hands.acts).toHaveLength(2);
    expect(r.verification).toMatchObject({ outcome: 'inert', verified: false, first_try_substeps: 1, response: { reaction: 'none' } });
    expect(r.verification?.note).toMatch(/^no reaction: nothing changed for 3000 ms/);
    await report(host);
    const [s] = suspects(link);
    expect(s!.said).toEqual({ what: 'nothing happens', expected: 'the edit dialog opens' });
    expect(s!.measurements).toHaveLength(1);
    expect(s!.measurements[0]!.frames).toEqual([imageRefFor(SCREENS.list).sha256]);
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

  it('the question is asked of the frame at the END of the grace period, not the first after-screenshot', async () => {
    // Below-threshold noise at 2000 ms makes the end-of-grace frame distinguishable from the 600 ms one.
    const { host, link } = make([{ frames: [{ at: 2000, shot: SCREENS.listNoise }], rect: EDIT }, { rect: EDIT }]);
    await host.call('look', {});
    await host.call('act', { instruction: 'click Edit' });
    const end = imageRefFor(SCREENS.listNoise);
    expect(host.lastActVerification?.firstTry?.ref.sha256).toBe(end.sha256);
    expect(host.lastActVerification?.firstTry?.ref.sha256).not.toBe(imageRefFor(SCREENS.list).sha256);
    await report(host);
    const [s] = suspects(link);
    expect(s!.measurements[0]!.frames).toEqual([end.sha256]);
    expect(link.blobs.has(end.sha256)).toBe(true);
  });
});
