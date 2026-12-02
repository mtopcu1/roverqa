// The exploration loop in the session host (spec §21, §22) with fake hands and a mocked vision endpoint:
// act-outcome check + deep-locate retry, multi-goal rejection, classification reports, hover pre-check,
// shortlist → pick → route → checklist.
import { ElementOutcome, MCP_TOOLS, Step, type SubStep, type SuspectReport } from '@roverqa/shared';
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

  it('second click: the retry on the SAME element changed the screen → note + first-try screen for the gate', async () => {
    const { host, link } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 100, top: 40, width: 96, height: 29 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 106, top: 42, width: 106, height: 32 }) },
    ]);
    await host.call('look', {});
    const r = await host.call('act', { instruction: 'click the Archive button' });
    expect(r.verification).toMatchObject({ verified: true, retried: true, first_try_substeps: 1 });
    expect(r.verification?.note).toMatch(/^second click/);
    expect(renderToolOutput('act', r)).toMatch(/second click/);
    const firstTry = host.lastActVerification?.firstTry;
    expect(firstTry).toBeDefined();
    // The gate asks on the screen after the first try (where "nothing happened" shows), not the current one.
    await host.call('report_suspect', {
      title: 'Archive needs two clicks',
      severity: 'S4',
      expected: 'archived on the first click',
      actual: 'nothing happened',
      steps: 'click Archive',
      symptom_check: 'Is the row still listed?',
      symptom_kind: 'static',
    });
    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    expect(suspect.gate?.symptom?.answer).toBe('yes');
    expect(suspect.gate?.symptom?.image.crop_of?.sha256 ?? suspect.gate?.symptom?.image.sha256).toBe(firstTry!.ref.sha256);
    expect(suspect.gate?.act?.verification.first_try_substeps).toBe(1);
  });

  it('default: the gate decides on the full screenshots only, and counts its checks', async () => {
    const { host, link } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 100, top: 40, width: 96, height: 29 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 106, top: 42, width: 106, height: 32 }) },
    ]);
    await host.call('look', {});
    await host.call('act', { instruction: 'click the Archive button' });
    const v = host.lastActVerification!;
    // first try (full) → current screen (full) → the full screen before the act.
    const answers: ('yes' | 'no')[] = ['no', 'yes', 'no'];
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
    expect(asked).toBe(3);
    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    expect(suspect.gate?.symptom?.answer).toBe('yes');
    expect(suspect.gate?.symptom?.image.crop_of).toBeUndefined();
    expect(suspect.gate?.symptom?.before_image).toEqual(v.before!.ref);
    expect(host.pendingCounterSnapshot).toMatchObject({ check_calls: 3 });
    expect(host.pendingCounterSnapshot.check_crops).toBeUndefined();
    expect(host.pendingCounterSnapshot.check_input_tokens).toBeGreaterThan(0);
  });

  it('legacy crop-first: second click + before/after: first try "no", current screen "yes" but already visible before the act → kept as the trigger', async () => {
    const { host, link } = make(SCREENS.list, [
      { after: SCREENS.list, mapped: mapped({ left: 100, top: 40, width: 96, height: 29 }) },
      { after: SCREENS.detail, mapped: mapped({ left: 106, top: 42, width: 106, height: 32 }) },
    ]);
    await host.call('look', {});
    await host.call('act', { instruction: 'click the Archive button' });
    host.ctx.cost.symptom_decision_on_full = false;
    const v = host.lastActVerification!;
    expect(v.firstTry).toBeDefined();
    expect(v.before).toBeDefined();
    // Gate order (each on the crop around the clicked element, then the full screen while the answer is "no"):
    // first try (no before comparison: it equals the before screen) → current screen → the same crop before the act.
    const answers: ('yes' | 'no')[] = ['no', 'no', 'yes', 'yes'];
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
    // Then the walk-back asks on the act's after frame ("no"): no earlier step shows it, the act stays the trigger.
    expect(asked).toBe(5);
    const { suspect } = (link.of('finding.suspect') as { suspect: SuspectReport }[])[0]!;
    // "Already visible" never rejects a static symptom (it only moves the trigger).
    expect(suspect.gate?.symptom?.answer).toBe('yes');
    expect(suspect.gate?.symptom?.explanation).toMatch(/^Already visible before the trigger.*kept the last act as the trigger/);
    const img = suspect.gate?.symptom?.image;
    expect(img?.crop_of?.sha256).not.toBe(v.firstTry!.ref.sha256); // answered on the current screen's crop
    const b = suspect.gate?.symptom?.before_image;
    expect(b?.crop_of).toEqual({ sha256: v.before!.ref.sha256, rect: img!.crop_of!.rect }); // same crop, before the act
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

describe('assignment flow (spec §21.2)', () => {
  const target = {
    target_id: 't1',
    screen_id: 'scr_target001',
    screen_name: 'Members › List',
    area: 'Members',
    kind: 'element',
    element: { label: 'Invite', type: 'button', region: 'header' },
    region_band: null,
    score: 0.9,
    reason: 'untried, high confidence, visited once',
    random: false,
    // biome-ignore lint/suspicious/noThenProperty: lab field (a pair debt's follow-up); replaced by the rebuild's Target contract
    then: null,
  };
  const next = {
    ...target,
    target_id: 't2',
    element: { label: 'Remove', type: 'button' as const, region: null },
    reason: 'untried: never pressed',
  };
  let n = 0;
  const assignment = (i: number) => ({
    pick_id: `pck_test000${i}`,
    kind: 'assigned',
    target: i === 0 ? target : next,
    free_reason: null,
    claim_id: 'clm_test0001',
    expires_at: null,
    route_needed: true,
  });
  const rpcs = (calls: unknown[]) =>
    ({
      'steer.assign': (p: { executed: string | null }) => {
        calls.push(p);
        if (p.executed) n++;
        return assignment(n);
      },
      'steer.skip': (p: unknown) => {
        calls.push(p);
        n++;
        return assignment(n);
      },
      'claim.renew': (p: unknown) => {
        calls.push({ renew: p });
        return { renewed: true, expires_at: null };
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
    }) as unknown as ConstructorParameters<typeof FakeLink>[0];

  it('follow: an act that ignores the assignment is refused after Rover routed to the target; naming it executes it', async () => {
    n = 0;
    const calls: unknown[] = [];
    const { host, hands } = make(SCREENS.list, [{ after: SCREENS.list }, { after: SCREENS.detail }], rpcs(calls));
    await host.call('look', {});
    // No target before the first act: it runs, and its result carries the first assignment.
    const first = await host.call('act', { instruction: 'press Escape' });
    expect(first.rejected).toBeNull();
    expect(renderToolOutput('act', first)).toMatch(
      /Your next assigned target: "Invite" \(button\) on Members › List \[scr_target001\] — untried, high confidence, visited once\. Execute it, or skip_target\(reason\)\./,
    );
    const acts = hands.acts.length;
    const off = await host.call('act', { instruction: 'click the Archive button' });
    expect(off.rejected).toMatch(
      /Not done: your assigned target is "Invite" \(button\) on Members › List.*Rover routed you there \(1 known step\)/,
    );
    expect(hands.acts.length).toBe(acts);
    expect(hands.replays).toEqual([[{ aiTap: 'Members' }]]);
    const done = await host.call('act', { instruction: 'click the Invite button' });
    expect(done.rejected).toBeNull();
    expect(calls).toContainEqual(expect.objectContaining({ executed: 'pck_test0000' }));
    expect(renderToolOutput('act', done)).toMatch(/Your next assigned target: "Remove" \(button\)/);
    // Claims are renewed automatically while working on the target.
    for (let i = 0; i < 3; i++) await host.call('act', { instruction: 'press Escape' });
    expect(calls.some((c) => (c as { renew?: unknown }).renew)).toBe(true);
  });

  it('skip_target: judged on the target screen (Rover routes there first), then logged with its reason and the next target assigned', async () => {
    n = 0;
    const calls: unknown[] = [];
    const { host, hands } = make(SCREENS.list, [{ after: SCREENS.list }, { after: SCREENS.detail }], rpcs(calls));
    await host.call('look', {});
    await host.call('act', { instruction: 'press Escape' });
    const first = await host.call('skip_target', { reason: 'I would rather test the board' });
    expect(first).toMatchObject({ skipped: false, route: { outcome: 'arrived' }, assignment: { element: { label: 'Invite' } } });
    expect(hands.replays).toEqual([[{ aiTap: 'Members' }]]);
    expect(renderToolOutput('skip_target', first)).toMatch(/Not skipped yet: you weren't on the target's screen/);
    expect(calls.filter((c) => (c as { reason?: string }).reason)).toHaveLength(0);
    const r = await host.call('skip_target', { reason: 'Invite needs an e-mail server the app does not have' });
    expect(calls).toContainEqual({
      job_id: 'job_test0001',
      pick_id: 'pck_test0000',
      screen_id: expect.anything(),
      reason: 'Invite needs an e-mail server the app does not have',
    });
    expect(r).toMatchObject({ skipped: true, assignment: { status: 'new', element: { label: 'Remove' } } });
    expect(MCP_TOOLS.skip_target.output.parse(r)).toBeTruthy();
    expect(renderToolOutput('skip_target', r)).toMatch(/Skip logged\.\nYour next assigned target: "Remove"[\s\S]*Checklist for/);
  });

  it('degrades when steering is offline: no assignment, acts are free', async () => {
    const { host } = make(SCREENS.list);
    await host.call('look', {});
    expect((await host.call('act', { instruction: 'press Escape' })).rejected).toBeNull();
    expect((await host.call('act', { instruction: 'click the Archive button' })).rejected).toBeNull();
  });
});
