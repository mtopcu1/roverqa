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

describe('shortlist flow (spec §21.2)', () => {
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
  };
  const rpcs = (calls: unknown[]) =>
    ({
      'steer.shortlist': () => ({
        shortlist_id: 'shl_test0001',
        targets: [target],
        brake: { area: 'Tasks', share: 0.31 },
        random_share: 0.2,
        free_exploration: { offered: false, reason: 'n/a' },
      }),
      'steer.pick': (p: unknown) => {
        calls.push(p);
        return {
          pick_id: 'pck_test0001',
          kind: 'shortlist',
          claim_id: 'clm_test0001',
          granted: true,
          held_by_other: false,
          expires_at: null,
          route_needed: true,
        };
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

  it('shortlist → pick_target routes there automatically and returns the checklist', async () => {
    const calls: unknown[] = [];
    const { host, hands } = make(SCREENS.list, [{ after: SCREENS.detail }], rpcs(calls));
    await host.call('look', {});
    const s = await host.call('shortlist', {});
    expect(renderToolOutput('shortlist', s)).toMatch(
      /Move on \(diversity brake\): Tasks has 31% of your steps \(limit 25%\)\. Leave Tasks now[\s\S]*- t1: "Invite" \(button\) on Members › List — untried/,
    );
    const p = await host.call('pick_target', { target_id: 't1', why: 'members are barely explored' });
    expect(calls[0]).toMatchObject({
      job_id: 'job_test0001',
      shortlist_id: 'shl_test0001',
      target_id: 't1',
      override: null,
      free: false,
      why: 'members are barely explored',
    });
    expect(hands.replays).toEqual([[{ aiTap: 'Members' }]]);
    expect(p).toMatchObject({ kind: 'shortlist', granted: true, element: 'Invite', route: { outcome: 'arrived', steps_total: 1 } });
    const text = renderToolOutput('pick_target', p);
    expect(text).toMatch(/Picked \(shortlist\): try "Invite" first/);
    expect(text).toMatch(/Checklist for/);
    // Claims are renewed automatically while working on the target.
    for (let i = 0; i < 3; i++) await host.call('act', { instruction: 'press Escape' });
    expect(calls.some((c) => (c as { renew?: unknown }).renew)).toBe(true);
  });

  it('pushes the shortlist into act results when the brain has not picked for a while', async () => {
    const calls: unknown[] = [];
    const { host } = make(SCREENS.list, [], rpcs(calls));
    await host.call('look', {});
    const outs = [];
    for (let i = 0; i < 6; i++) outs.push(await host.call('act', { instruction: 'press Escape' }));
    expect(outs.slice(0, 5).every((o) => !o.shortlist)).toBe(true);
    expect(outs[5]!.shortlist?.targets.map((t) => t.target_id)).toEqual(['t1']);
    expect(renderToolOutput('act', outs[5]!)).toMatch(/Memory suggests where to go next\.\n[\s\S]*- t1: "Invite"/);
    // pick_target works on the pushed shortlist and resets the counter.
    const p = await host.call('pick_target', { target_id: 't1', why: 'suggested' });
    expect(p.kind).toBe('shortlist');
    expect((await host.call('act', { instruction: 'press Escape' })).shortlist).toBeFalsy();
  });

  /** rpcs() with the brake on `area` (null: no brake). */
  const brakedOn = (calls: unknown[], area: () => string | null) => {
    const r = rpcs(calls) as unknown as Record<string, (p: unknown) => Record<string, unknown>>;
    return {
      ...r,
      'steer.shortlist': (p: unknown) => ({ ...r['steer.shortlist']!(p), brake: area() ? { area: area(), share: 0.31 } : null }),
    } as unknown as ConstructorParameters<typeof FakeLink>[0];
  };

  it('says "move on" on every act while the brain works in the braked area (spec §21.8)', async () => {
    let area: string | null = null;
    const { host } = make(
      SCREENS.list,
      [],
      brakedOn([], () => area),
    );
    area = (await host.call('look', {})).location.name!.split(' › ')[0]!;
    await host.call('shortlist', {});
    for (let i = 0; i < 2; i++) {
      const next = await host.call('act', { instruction: 'press Escape' });
      expect(next.shortlist?.brake).toMatchObject({ area });
      expect(renderToolOutput('act', next)).toMatch(
        /Move on \(diversity brake\): .+ has 31% of your steps \(limit 25%\)[\s\S]*- t1: "Invite"/,
      );
    }
  });

  it('refuses acts in the braked area that are not a shortlist target, twice in a row at most', async () => {
    const calls: unknown[] = [];
    let area: string | null = null;
    const { host, hands } = make(
      SCREENS.list,
      [],
      brakedOn(calls, () => area),
    );
    area = (await host.call('look', {})).location.name!.split(' › ')[0]!;
    await host.call('shortlist', {});
    const acts = () => hands.acts.length;
    const before = acts();
    // An explicit override back into the area is refused...
    await expect(
      host.call('pick_target', { override: { element: 'Archive', description: 'archive a task' }, why: 'risky' }),
    ).rejects.toThrow(/Refused by the diversity brake/);
    // ...and so is an act that isn't a shortlist target (an implicit override).
    const r = await host.call('act', { instruction: 'click the Archive button' });
    expect(r.rejected).toMatch(
      /Refused by the diversity brake: .+ has 31% of your steps \(limit 25%\).*pick_target .*t1 \(Members › List\)/,
    );
    expect(renderToolOutput('act', r)).toMatch(/Refused by the diversity brake/);
    expect(acts()).toBe(before);
    expect(calls).toHaveLength(0);
    // The third attempt in a row goes through (a dialog may need closing) and is recorded as an override.
    const third = await host.call('act', { instruction: 'click the Archive button' });
    expect(third.rejected).toBeNull();
    expect(calls[0]).toMatchObject({ target_id: null, override: { description: 'click the Archive button' } });
  });

  it('the brake lets through acts on a shortlist target and Escape', async () => {
    const calls: unknown[] = [];
    let area: string | null = null;
    const { host } = make(
      SCREENS.list,
      [],
      brakedOn(calls, () => area),
    );
    area = (await host.call('look', {})).location.name!.split(' › ')[0]!;
    await host.call('shortlist', {});
    expect((await host.call('act', { instruction: 'press Escape' })).rejected).toBeNull();
    expect((await host.call('act', { instruction: 'click the Invite button' })).rejected).toBeNull();
    expect(calls.at(-1)).toMatchObject({ target_id: 't1', override: null });
  });

  it('a brake on another area, or none, pushes the shortlist every few acts only', async () => {
    for (const area of ['Members', null]) {
      const { host } = make(
        SCREENS.list,
        [],
        brakedOn([], () => area),
      );
      await host.call('look', {});
      await host.call('shortlist', {});
      expect((await host.call('act', { instruction: 'press Escape' })).shortlist).toBeFalsy();
    }
  });

  it('records implicit picks when the brain acts on a shown shortlist without pick_target()', async () => {
    const calls: unknown[] = [];
    const { host } = make(SCREENS.list, [], rpcs(calls));
    await host.call('look', {});
    await host.call('shortlist', {});
    await host.call('act', { instruction: 'click the Invite button' });
    expect(calls[0]).toMatchObject({ target_id: 't1', override: null, why: '(implicit, from the act) click the Invite button' });
    // Answered once: the next act records nothing.
    await host.call('act', { instruction: 'press Escape' });
    expect(calls.filter((c) => (c as { why?: string }).why)).toHaveLength(1);
    // A new shortlist ignored by the brain is an override with the act as the reason.
    await host.call('shortlist', {});
    await host.call('act', { instruction: 'click the Archive button' });
    expect(calls.at(-1)).toMatchObject({ target_id: null, override: { description: 'click the Archive button' } });
  });

  it('override with own target and reason is passed through', async () => {
    const calls: unknown[] = [];
    const { host } = make(SCREENS.list, [], rpcs(calls));
    await host.call('look', {});
    await host.call('shortlist', {});
    const p = await host.call('pick_target', {
      override: { element: 'Archive', description: 'archive a done task' },
      why: 'archiving looks risky',
    });
    expect(calls[0]).toMatchObject({
      target_id: null,
      override: { screen_id: null, element_label: 'Archive', description: 'archive a done task' },
    });
    expect(p.route).toBeNull();
  });

  it('degrades when steering is offline: empty shortlist, free exploration', async () => {
    const { host } = make(SCREENS.list);
    const s = await host.call('shortlist', {});
    expect(s).toMatchObject({ targets: [], free_exploration: { offered: true } });
    const p = await host.call('pick_target', { free: true, why: 'nothing to pick' });
    expect(p.kind).toBe('free');
    expect(MCP_TOOLS.pick_target.output.parse(p)).toBeTruthy();
  });
});
