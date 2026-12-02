// Mission focus (explore/mission.ts): a checklist derived from the goal text, tracked while the session runs, and
// checked at done(). Each case names the general class of goal or UI behaviour it covers; goals are generic prose,
// tailored to no app.
import { SessionBriefing } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderBriefing } from '../src/brain/prompt.js';
import { MissionTracker, missionChecklist, type ScreenText } from '../src/explore/mission.js';
import { SessionHost } from '../src/host/session.js';
import { renderToolOutput } from '../src/mcp/render.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';

const screen = (o: Partial<ScreenText>): ScreenText => ({
  name: null,
  area: null,
  title: null,
  nav: null,
  overlay: null,
  regions: [],
  controls: [],
  ...o,
});

const CHANGE_THEN_VERIFY_IN_TWO_PLACES = 'Delete the "Groceries" item, then verify it is gone from the list and the board view.';

describe('deriving the checklist from the goal', () => {
  it('a change followed by a verification in two places: one do check, one see check per place', () => {
    const checks = missionChecklist(CHANGE_THEN_VERIFY_IN_TWO_PLACES);
    expect(checks.map((c) => [c.n, c.kind, c.place.join(' ')])).toEqual([
      [1, 'do', ''],
      [2, 'see', 'list'],
      [3, 'see', 'board'],
    ]);
    expect(checks[0]!.verbs).toContain('remove');
    expect(checks[2]!.text).toBe('on the board: verify it is gone from the list and the board view');
  });

  it('"check the box" is a press, not a verification (form controls named by the same verb)', () => {
    const checks = missionChecklist('Open settings, check the "Dark mode" box and save.');
    expect(checks.map((c) => c.kind)).toEqual(['do', 'do', 'do']);
  });

  it('quoted values are content, never structure (typed text containing sequence words)', () => {
    const checks = missionChecklist('Rename the project to "Plan, then ship" and check that the new name is shown in the sidebar.');
    expect(checks.map((c) => [c.kind, c.text])).toEqual([
      ['do', 'Rename the project to "Plan, then ship"'],
      ['see', 'check that the new name is shown in the sidebar'],
    ]);
  });

  it('an expected state without a verify verb is still a verification ("it should be…")', () => {
    const checks = missionChecklist('Archive the oldest entry. It should no longer be listed in the inbox.');
    expect(checks.map((c) => [c.kind, c.place.join(' ')])).toEqual([
      ['do', ''],
      ['see', 'inbox'],
    ]);
  });

  it('an empty goal has no checks', () => {
    expect(missionChecklist(null)).toEqual([]);
    expect(missionChecklist('   ')).toEqual([]);
  });
});

describe('tracking the checks while the session runs', () => {
  it('a change is done by an act with the same verb or a synonym, only when the act did something', () => {
    const t = new MissionTracker(CHANGE_THEN_VERIFY_IN_TWO_PLACES);
    t.noteAct('click the Remove button on the Groceries row', false);
    expect(t.checks[0]!.done).toBe(false);
    t.noteAct('click the Remove button on the Groceries row', true);
    expect(t.checks[0]!.done).toBe(true);
  });

  it('a verification before the change proves nothing (looking first, changing after)', () => {
    const t = new MissionTracker(CHANGE_THEN_VERIFY_IN_TWO_PLACES);
    t.noteScreen(screen({ name: 'Items list' }));
    expect(t.missing().map((c) => c.n)).toEqual([1, 2, 3]);
    t.noteAct('delete the Groceries item', true);
    t.noteScreen(screen({ name: 'Items list' }));
    expect(t.missing().map((c) => c.n)).toEqual([3]);
  });

  it('each named place needs a screen that names it (a view switch the mission drifted past)', () => {
    const t = new MissionTracker(CHANGE_THEN_VERIFY_IN_TWO_PLACES);
    t.noteAct('delete the Groceries item', true);
    t.noteScreen(screen({ name: 'Items', regions: ['list'] }));
    t.noteScreen(screen({ name: 'Settings', controls: ['Save'] }));
    expect(t.missing().map((c) => c.text)).toEqual(['on the board: verify it is gone from the list and the board view']);
    t.noteScreen(screen({ nav: 'Boards' }));
    expect(t.missing()).toEqual([]);
  });

  it('a single-clause goal is its own checklist: nothing is tracked', () => {
    expect(new MissionTracker('Open the first task').checks).toEqual([]);
  });
});

describe('done() and the brain', () => {
  let vision: MockVision;
  beforeAll(async () => {
    vision = await new MockVision(() => 'OK').start();
  });
  afterAll(() => vision.stop());

  const host = (missionGoal: string) =>
    new SessionHost(
      sessionContext({ mode: 'mission', missionGoal }),
      new FakeHands(SCREENS.list),
      new VisionClient(visionEndpoint(vision.url)),
      new FakeLink(),
      async () => {},
    );

  it('a mission declared completed with checks missing is sent back once, then ends with them in the summary', async () => {
    const h = host(CHANGE_THEN_VERIFY_IN_TWO_PLACES);
    const first = await h.call('done', { outcome: 'completed', summary: 'deleted it' });
    expect(first.acknowledged).toBe(false);
    expect(first.missing_checks).toHaveLength(3);
    expect(h.doneResult).toBeNull();
    expect(renderToolOutput('done', first)).toContain('- on the board: verify it is gone');

    expect(await h.call('done', { outcome: 'completed', summary: 'deleted it; no board here' })).toEqual({ acknowledged: true });
    expect(h.doneResult?.summary).toMatch(/^deleted it; no board here \[mission checks not done: Delete the "Groceries" item; /);
  });

  it('a blocked mission is never sent back: it reports why already', async () => {
    const h = host(CHANGE_THEN_VERIFY_IN_TWO_PLACES);
    expect(await h.call('done', { outcome: 'blocked', summary: 'login failed' })).toEqual({ acknowledged: true });
    expect(h.doneResult?.summary).toContain('[mission checks not done:');
  });

  it('the briefing lists a multi-step goal as a numbered checklist; a single-step goal gets no list', () => {
    const base = SessionBriefing.parse({
      project_name: 'p',
      persona_prompt: '',
      mode: 'mission',
      mission_goal: CHANGE_THEN_VERIFY_IN_TWO_PLACES,
      handover_summary: null,
      known_screens: [],
      least_visited: [],
      flows_tested: [],
      open_findings: [],
      known_limits: [],
      vocabulary: [],
      credential_refs: [],
    });
    const text = renderBriefing(base);
    expect(text).toContain('Mission checklist');
    expect(text).toContain('3. on the board: verify it is gone from the list and the board view');
    expect(renderBriefing({ ...base, mission_goal: 'Open the first task' })).not.toContain('Mission checklist');
  });
});
