// The exploration loop in the session host (spec §21, §22) with fake hands and a mocked vision endpoint:
// act-outcome check + deep-locate retry, multi-goal rejection, classification reports, hover pre-check,
// the assignment in the act's answer, skip_target, checklist.
import {
  Assignment,
  type AssignmentResult,
  ElementOutcome,
  known,
  MCP_TOOLS,
  newRecordId,
  Step,
  type SubStep,
  type SuspectReport,
} from '@roverqa/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyAct } from '../src/explore/verify.js';
import { SessionHost } from '../src/host/session.js';
import { solidPng } from '../src/image/png.js';
import { renderToolOutput } from '../src/mcp/render.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision, type VisionRequest } from './helpers/mock-vision.js';

const ELEMENTS = [
  'New task|button|header|high',
  'Archive|button|main list|high',
  'row title link|link|main list|high',
  'Title|input|main list|high',
  'sort arrow|icon|main list|low',
  'help|icon|footer bar|medium',
];
let yesNo: (req: VisionRequest) => 'yes' | 'no' = () => 'yes';
let area = 0;
function responder(req: VisionRequest): string {
  if (req.prompt.includes('STRUCTURE')) {
    area++;
    return JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(area), elements: ELEMENTS, counters: ['Showing 1-16 of 41'] });
  }
  if (req.prompt.includes('yes/no question')) {
    const a = yesNo(req);
    return JSON.stringify({ answer: a, explanation: a === 'yes' ? 'it is' : 'it is not' });
  }
  return 'OK';
}

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision(responder).start();
});
afterAll(() => vision.stop());
beforeEach(() => {
  yesNo = () => 'yes';
});

function make(
  start: Buffer,
  script: ConstructorParameters<typeof FakeHands>[1] = [],
  rpcs: ConstructorParameters<typeof FakeLink>[0] = {},
) {
  const hands = new FakeHands(start, script);
  const link = new FakeLink({ 'screen.identify': memoryMatcher().identify, ...rpcs });
  const host = new SessionHost(
    sessionContext({ mode: 'discovery' }),
    hands,
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  return { host, hands, link };
}
const outcomes = (link: FakeLink) => (link.of('element.outcome') as { outcome: unknown }[]).map((p) => ElementOutcome.parse(p.outcome));
const steps = (link: FakeLink) => (link.of('step') as { step: unknown }[]).map((p) => Step.parse(p.step));

describe('act-outcome check (spec §22)', () => {
  it('nothing changed: retries once with deep-locate, then reports act_failed (never a suspect)', async () => {
    const { host, hands, link } = make(SCREENS.list);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click the Archive button' });
    expect(hands.acts).toHaveLength(2);
    expect(hands.actOpts.map((o) => !!o.deepLocate)).toEqual([false, true]);
    expect(r.verification).toMatchObject({ outcome: 'inert', verified: false, method: 'pixel', retried: true });
    const text = renderToolOutput('act', r);
    expect(text).toMatch(/act_failed/);
    expect(text).toMatch(/NOT an app bug/);
    const step = steps(link).at(-1)!;
    expect(step.result.verification).toMatchObject({ verified: false, retried: true });
    expect(host.lastActVerification).toEqual({
      stepId: step.id,
      verification: r.verification,
      targetRect: null,
      before: { png: expect.any(Buffer), ref: step.screenshot_before },
      after: { png: expect.any(Buffer), ref: step.screenshot_after },
      instruction: 'click the Archive button',
      screenName: expect.any(String),
    });
    expect(link.of('finding.suspect')).toHaveLength(0);
    // A high-confidence element that did nothing is a dead-control CANDIDATE for the findings checks.
    expect(outcomes(link).at(-1)).toMatchObject({ probe: 'act', outcome: 'dead_control_candidate', element: { label: 'Archive' } });
  });

  it('Midscene "ok" is not trusted alone: a missed click on a low-confidence element is just inert', async () => {
    const { host, link } = make(SCREENS.list);
    await host.call('look', {});
    await host.call('act', { instruction: 'click the sort arrow' });
    expect(outcomes(link).at(-1)).toMatchObject({ outcome: 'inert', element: { label: 'sort arrow' } });
  });

  it('a screen change is an exit, verified by pixels, and reported with the destination', async () => {
    const { host, hands, link } = make(SCREENS.list, [{ after: SCREENS.detail }]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click the row title link' });
    expect(hands.acts).toHaveLength(1);
    expect(r.verification).toMatchObject({ outcome: 'exit', verified: true, method: 'pixel', retried: false });
    expect(renderToolOutput('act', r)).toMatch(/Effect: went to another screen/);
    // First arrival: the checklist comes with the act result.
    expect(r.checklist?.escape_back_tried).toBe(false);
    expect(renderToolOutput('act', r)).toMatch(/Checklist for .*\n- Untried: /);
    const o = outcomes(link).at(-1)!;
    expect(o).toMatchObject({ outcome: 'exit', element: { label: 'row title link', type: 'link' } });
    expect(o.to_screen_id).toBe(r.screen.location.screen_id);
    expect(o.to_observation_id).not.toBeNull();
  });

  const tap = (rect: SubStep['rect']): SubStep => ({
    index: 0,
    kind: 'action',
    status: 'finished',
    started_at: '2026-11-24T12:00:00.000Z',
    duration_ms: 5,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: 'Archive button',
    center: null,
    rect,
    action_type: 'Tap',
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
  });
  const mapped = (rect: SubStep['rect']) => ({ substeps: [tap(rect)], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } });

  it('second click: the retry on the SAME element changed the screen → note, and the question of a report is asked of the screen now', async () => {
    const { host, link } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 100, top: 40, width: 96, height: 29 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 106, top: 42, width: 106, height: 32 }) },
    ]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click the Archive button' });
    expect(r.verification).toMatchObject({ verified: true, retried: true, first_try_substeps: 1 });
    expect(r.verification?.note).toMatch(/^second click/);
    expect(renderToolOutput('act', r)).toMatch(/second click/);
    const v = host.lastActVerification!;
    // The frame after the first try is kept as evidence of the timing; nothing is asked of it.
    expect(v.firstTry).toBeDefined();
    let asked = 0;
    yesNo = () => {
      asked++;
      return 'yes';
    };
    await host.call('report_suspect', {
      title: 'Archive needs two clicks',
      severity: 'S4',
      expected: 'archived on the first click',
      actual: 'nothing happened',
      steps: 'click Archive',
      symptom_check: 'Is the row still listed?',
      symptom_kind: 'static',
    });
    expect(asked).toBe(1);
    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    expect(suspect.gate?.symptom?.answer).toBe('yes');
    expect(suspect.gate?.symptom?.image.sha256).toBe(v.after.ref.sha256);
    expect(suspect.gate?.act?.verification.first_try_substeps).toBe(1);
  });

  it('default: one question on the full screenshot, sent whatever the answer, and its check is counted', async () => {
    const { host, link } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 100, top: 40, width: 96, height: 29 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 106, top: 42, width: 106, height: 32 }) },
    ]);
    await host.call('look', {});
    await host.call('act', { instruction: 'click the Archive button' });
    let asked = 0;
    yesNo = () => {
      asked++;
      return 'no';
    };
    await host.call('report_suspect', {
      title: 'Header shows a stale count',
      severity: 'S4',
      expected: 'count updated',
      actual: 'count unchanged',
      steps: 'click Archive',
      symptom_check: 'Does the header show a stale count?',
      symptom_kind: 'static',
    });
    expect(asked).toBe(1);
    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    expect(suspect.gate?.symptom?.answer).toBe('no');
    expect(suspect.gate?.symptom?.image.crop_of).toBeUndefined();
    expect(suspect.gate?.symptom?.before_image).toBeUndefined();
    expect(host.pendingCounterSnapshot).toMatchObject({ check_calls: 1 });
    expect(host.pendingCounterSnapshot.check_crops).toBeUndefined();
    expect(host.pendingCounterSnapshot.check_input_tokens).toBeGreaterThan(0);
  });

  it('legacy crop-first: the crop around the acted-on element, then the full screen; no earlier frame is asked', async () => {
    const { host, link } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 100, top: 40, width: 96, height: 29 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 106, top: 42, width: 106, height: 32 }) },
    ]);
    await host.call('look', {});
    await host.call('act', { instruction: 'click the Archive button' });
    host.ctx.cost.symptom_decision_on_full = false;
    const v = host.lastActVerification!;
    const answers: ('yes' | 'no')[] = ['no', 'yes'];
    let asked = 0;
    yesNo = () => answers[asked++] ?? 'no';
    await host.call('report_suspect', {
      title: 'Header shows a stale count',
      severity: 'S4',
      expected: 'count updated',
      actual: 'count unchanged',
      steps: 'click Archive',
      symptom_check: 'Does the header show a stale count?',
      symptom_kind: 'static',
    });
    expect(asked).toBe(2);
    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    expect(suspect.gate?.symptom?.answer).toBe('yes');
    expect(suspect.gate?.symptom?.image.sha256).toBe(v.after.ref.sha256);
    expect(host.pendingCounterSnapshot).toMatchObject({ check_calls: 2, check_crops: 1, check_crop_fallbacks: 1 });
  });

  it('a retry that taps elsewhere is a corrected misclick, not a second click', async () => {
    const { host } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 10, top: 10, width: 40, height: 16 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 200, top: 120, width: 60, height: 16 }) },
    ]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click the Archive button' });
    expect(r.verification).toMatchObject({ verified: true, retried: true, note: null });
    expect(r.verification?.first_try_substeps ?? null).toBeNull();
    expect(host.lastActVerification?.firstTry).toBeUndefined();
  });

  it('a press of Escape that changes nothing is not an act failure', async () => {
    const { host, hands } = make(SCREENS.list);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'press Escape' });
    expect(hands.acts).toHaveLength(1);
    expect(r.verification).toMatchObject({ outcome: 'inert', verified: null });
  });

  it('expected screen known: a one-question vision check settles it', async () => {
    const client = new VisionClient(visionEndpoint(vision.url));
    yesNo = () => 'no';
    const before = vision.requests.length;
    const r = await verifyAct(client, {
      instruction: 'click Settings',
      outcome: 'exit',
      retried: false,
      expect: { kind: 'screen', screenId: 'scr_settings1', name: 'Settings › Form' },
      afterScreenId: 'scr_other0001',
      afterPng: SCREENS.detail,
      changedBox: null,
    });
    expect(r.verification).toMatchObject({ verified: false, method: 'vision' });
    const q = vision.requests.slice(before);
    expect(q).toHaveLength(1);
    expect(q[0]!.images).toBe(1);
    expect(q[0]!.prompt).toContain('"Settings › Form"');
    yesNo = () => 'yes';
    const ok = await verifyAct(client, {
      instruction: 'open the menu',
      outcome: 'exit',
      retried: false,
      expect: { kind: 'local', what: 'a menu opens' },
      afterScreenId: null,
      afterPng: SCREENS.detail,
      changedBox: { left: 10, top: 10, width: 50, height: 40 },
    });
    expect(ok.verification).toMatchObject({ verified: true, method: 'vision' });
    // The local check runs on a crop, not the full screenshot.
    expect(vision.requests.length).toBe(before + 2);
  });

  it('matching expectation needs no vision call', async () => {
    const before = vision.requests.length;
    const r = await verifyAct(new VisionClient(visionEndpoint(vision.url)), {
      instruction: 'click Settings',
      outcome: 'exit',
      retried: false,
      expect: { kind: 'screen', screenId: 'scr_settings1', name: 'Settings' },
      afterScreenId: 'scr_settings1',
      afterPng: SCREENS.detail,
      changedBox: null,
    });
    expect(r.verification.verified).toBe(true);
    expect(vision.requests.length).toBe(before);
  });
});

describe('single-goal acts', () => {
  it('rejects a multi-goal instruction with a hint, without touching the screen', async () => {
    const { host, hands, link } = make(SCREENS.list);
    await host.call('look', {});
    const n = steps(link).length;
    const r = await host.call('act', { instruction: 'open Settings, then switch to dark mode and go back to Tasks' });
    expect(r.rejected).toMatch(/goals/);
    expect(hands.acts).toHaveLength(0);
    expect(steps(link)).toHaveLength(n);
    expect(renderToolOutput('act', r)).toMatch(/^Rejected: .*\nNothing was done\./s);
  });
});

describe('describe v2 in the brain text', () => {
  it('lists elements with confidence, visible numbers and overlaps', async () => {
    const { host } = make(SCREENS.list);
    const v = await host.call('look', {});
    const text = renderToolOutput('look', v);
    expect(text).toMatch(/Elements: New task \[button\]; .*sort arrow \[icon, low\]/);
    expect(text).toMatch(/Numbers shown: Showing 1-16 of 41/);
  });
});

describe('hover pre-check and arrival checklist (spec §21.4, §21.6)', () => {
  it('hovers only medium/low candidates and raises confidence on visible feedback', async () => {
    const { host, hands, link } = make(SCREENS.list);
    const sortRect = { left: 200, top: 60, width: 16, height: 16 };
    hands.locations = [
      { match: 'sort arrow', rect: sortRect },
      { match: 'help', rect: { left: 290, top: 150, width: 20, height: 20 } },
    ];
    hands.hoverShots = [
      {
        rect: sortRect,
        shot: solidPng(
          320,
          180,
          [240, 240, 240],
          [
            { rect: { left: 0, top: 0, width: 80, height: 180 }, rgb: [30, 30, 60] },
            { rect: { left: 190, top: 50, width: 40, height: 36 }, rgb: [0, 0, 255] },
          ],
        ),
      },
    ];
    await host.call('look', {});
    const c = await host.call('checklist', {});
    const hovers = outcomes(link).filter((o) => o.probe === 'hover');
    expect(hovers.map((h) => h.element.label).sort()).toEqual(['help', 'sort arrow']);
    expect(hovers.find((h) => h.element.label === 'sort arrow')).toMatchObject({ outcome: 'hover_feedback', confidence_after: 'medium' });
    expect(hovers.find((h) => h.element.label === 'help')).toMatchObject({ outcome: 'no_hover_feedback', confidence_after: 'medium' });
    expect(c.untried_elements.find((e) => e.label === 'sort arrow')?.confidence).toBe('medium');
    // Second checklist: no repeated hovers.
    await host.call('checklist', {});
    expect(outcomes(link).filter((o) => o.probe === 'hover')).toHaveLength(2);
  });

  it('tracks tried elements, input classes, Escape and double-click', async () => {
    const { host } = make(SCREENS.list, [{ after: SCREENS.list }]);
    await host.call('look', {});
    let c = await host.call('checklist', {});
    expect(c.untried_elements.map((e) => e.label)).toContain('Archive');
    expect(c.untried_inputs).toEqual([{ field: 'Title', classes: ['empty', 'long', 'special', 'invalid'] }]);
    expect(c).toMatchObject({ escape_back_tried: false, double_click_tried: false, unscrolled: true, done: false });
    await host.call('act', { instruction: 'click the Archive button' });
    await host.call('act', { instruction: 'press Escape' });
    c = await host.call('checklist', {});
    expect(c.untried_elements.map((e) => e.label)).not.toContain('Archive');
    expect(c.escape_back_tried).toBe(true);
    const text = renderToolOutput('checklist', c);
    expect(text).toMatch(/Field "Title": try empty, long, special, invalid input/);
    expect(text).toMatch(/Double-click/);
  });
});

describe('assignment flow', () => {
  const offered = (id: string, label: string) =>
    Assignment.parse({
      id: newRecordId('assignment'),
      job_id: 'job_test0001',
      target: {
        id,
        screen_id: 'screen-members',
        state_id: 'state-members',
        element: { element_id: known('el_sample_invite', 1, 'engine') },
        label,
        why: { type: 'untried' },
      },
    });
  const results = (link: FakeLink) => (link.of('assignment.result') as { result: AssignmentResult }[]).map((p) => p.result);
  /** A session whose control offers two assignments, one after the other. */
  const offering = (plan: ConstructorParameters<typeof FakeHands>[1]) => {
    const made = make(SCREENS.list, plan);
    const list = [offered('t1', 'Invite'), offered('t2', 'Remove')];
    const ids = list.map((a) => a.id);
    made.link.assignments = list;
    return { ...made, ids };
  };

  it('follow: an act runs whatever it names; only the act the brain marks for the assignment executes it', async () => {
    const { host, hands, link } = offering([{ after: SCREENS.list }, { after: SCREENS.detail }]);
    await host.call('look', {});
    // No target before the first act: it runs, and its result carries the first assignment.
    const first = await host.call('act', { instruction: 'press Escape' });
    expect(first.rejected).toBeNull();
    expect(renderToolOutput('act', first)).toMatch(
      /Your next assigned target: "Invite" \(other\) on its screen \[screen-members\] . nobody has tried it yet\. Go to its screen if you are not on it, then execute it with act\(\.\.\., for_assignment: true\), or skip_target\(reason_code, reason\)\./,
    );
    // Nothing is refused: an act for something else runs, and so does one that names the target.
    const acts = hands.acts.length;
    expect((await host.call('act', { instruction: 'click the Archive button' })).rejected).toBeNull();
    expect((await host.call('act', { instruction: 'click the Invite button' })).rejected).toBeNull();
    expect(hands.acts.length).toBeGreaterThanOrEqual(acts + 2);
    expect(hands.replays).toEqual([]);
    // This session has no app instance and writes no inputs: an act that made none leaves the assignment as it is.
    expect(results(link)).toEqual([]);
    expect(link.asked).toBe(1);
  });

  it('skip_target: sent as the brain said it, as the result of the assignment, and the next one is asked for', async () => {
    const { host, hands, link, ids } = offering([{ after: SCREENS.list }, { after: SCREENS.detail }]);
    await host.call('look', {});
    await host.call('act', { instruction: 'press Escape' });
    const r = await host.call('skip_target', { reason_code: 'other', reason: 'I would rather test the board' });
    expect(results(link)).toEqual([
      { assignment_id: ids[0], result: { type: 'skipped', reason_code: 'other', said: 'I would rather test the board' } },
    ]);
    // The agent is not moved: the answer has the next assignment and the checklist of the screen it is on.
    expect(hands.replays).toEqual([]);
    expect(r).toMatchObject({ route: null, assignment: { status: 'new', element: { label: 'Remove' } } });
    expect(MCP_TOOLS.skip_target.output.parse(r)).toBeTruthy();
    expect(renderToolOutput('skip_target', r)).toMatch(/Skip logged\.\nYour next assigned target: "Remove"[\s\S]*Checklist for/);
  });

  it('degrades when control is offline: no assignment, acts are free', async () => {
    const { host, link } = make(SCREENS.list);
    link.offline = true;
    await host.call('look', {});
    expect((await host.call('act', { instruction: 'press Escape' })).rejected).toBeNull();
    expect((await host.call('act', { instruction: 'click the Archive button' })).rejected).toBeNull();
  });
});
