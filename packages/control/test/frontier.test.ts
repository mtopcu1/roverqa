// Frontier scoring, the diversity brake and the random share on synthetic maps (spec §21.2, §21.8, §21.9).
import { describe, expect, it } from 'vitest';
import {
  brakeOf,
  DEFAULT_FRONTIER,
  elementKey,
  type FrontierElement,
  type FrontierInput,
  type FrontierScreen,
  mergeAreas,
  missionAreas,
  scoreOpenExits,
  seededRng,
  shortlist,
  targetId,
} from '../src/steering/frontier.js';

const screen = (id: string, area: string, visits: number, extra: Partial<FrontierScreen> = {}): FrontierScreen => ({
  id,
  name: `${area} ${id}`,
  area,
  visits,
  has_unseen_scroll: false,
  regions_seen: [0],
  seed_only: false,
  changed_in_build: null,
  ...extra,
});
const el = (screen_id: string, label: string, extra: Partial<FrontierElement> = {}): FrontierElement => {
  const e = {
    screen_id,
    label,
    type: 'button',
    region: 'main',
    confidence: 'high' as const,
    status: 'untried' as const,
    hover: null,
    ...extra,
  };
  return { ...e, key: elementKey(e) };
};

function input(over: Partial<FrontierInput> = {}): FrontierInput {
  return {
    screens: [],
    elements: [],
    current_screen_id: null,
    distance: new Map(),
    claimed_targets: new Set(),
    claimed_areas: new Set(),
    persona_text: '',
    build_id: null,
    area_steps: new Map(),
    cfg: { ...DEFAULT_FRONTIER, random_share: 0 },
    rng: seededRng('t'),
    ...over,
  };
}

const score = (targets: ReturnType<typeof scoreOpenExits>, id: string) => targets.find((t) => t.target_id === id)!.score;

describe('frontier scoring', () => {
  it('only untried candidates are open exits; tried, inert and dead ones are not offered again', () => {
    const s = [screen('s1', 'tasks', 3)];
    const els = [
      el('s1', 'New'),
      el('s1', 'Save', { status: 'exit' }),
      el('s1', 'Sort', { status: 'local' }),
      el('s1', 'Logo', { status: 'inert' }),
      el('s1', 'Export', { status: 'dead_candidate' }),
      el('s1', 'Footer text', { type: 'text', confidence: 'low' }),
      el('s1', 'Demo account:', { type: 'other' }),
      el('s1', 'demo@example.test', { type: 'other' }),
    ];
    const t = scoreOpenExits(input({ screens: s, elements: els }));
    expect(t.map((x) => x.element?.label)).toEqual(['New']);
  });

  it('scores: confidence, few visits, changed in build, persona fit, seed hint; claimed areas down', () => {
    const s = [
      screen('few', 'a', 0),
      screen('many', 'b', 20),
      screen('changed', 'c', 20, { changed_in_build: 'b2' }),
      screen('claimed', 'd', 0),
      screen('seed', 'e', 0, { seed_only: true }),
    ];
    const els = [
      el('few', 'Go'),
      el('many', 'Go'),
      el('many', 'Maybe', { confidence: 'medium' }),
      el('changed', 'Go'),
      el('claimed', 'Go'),
      el('many', 'Keyboard shortcuts', { type: 'link' }),
    ];
    const reach = new Map(s.map((x) => [x.id, 1]));
    const t = scoreOpenExits(
      input({
        screens: s,
        elements: els,
        distance: reach,
        build_id: 'b2',
        claimed_areas: new Set(['d']),
        persona_text: 'Power user who loves keyboard shortcuts',
      }),
    );
    const id = (sid: string, label: string, kind = 'element') =>
      targetId(sid, kind as 'element', elementKey({ label, type: label.startsWith('Key') ? 'link' : 'button', region: 'main' }));
    expect(score(t, id('few', 'Go'))).toBeGreaterThan(score(t, id('many', 'Go')));
    expect(score(t, id('changed', 'Go'))).toBeGreaterThan(score(t, id('many', 'Go')));
    expect(score(t, id('many', 'Go'))).toBeGreaterThan(score(t, id('many', 'Maybe', 'hover')));
    expect(score(t, id('many', 'Keyboard shortcuts'))).toBeGreaterThan(score(t, id('many', 'Go')));
    expect(score(t, id('claimed', 'Go'))).toBeLessThan(score(t, id('few', 'Go')));
    expect(t.find((x) => x.target_id === targetId('seed', 'screen', 'seed'))!.reason).toContain('seed map hint');
    expect(t.find((x) => x.target_id === id('changed', 'Go'))!.reason).toContain('changed in this build');
  });

  it('medium/low confidence elements ask for a hover check first; no hover feedback on a low one drops it', () => {
    const s = [screen('s', 'a', 1)];
    const t = scoreOpenExits(
      input({
        screens: s,
        elements: [
          el('s', 'Icon', { confidence: 'low' }),
          el('s', 'Chip', { confidence: 'low', hover: 'none' }),
          el('s', 'Tag', { confidence: 'medium', hover: 'feedback' }),
        ],
      }),
    );
    expect(t.map((x) => [x.element!.label, x.kind])).toEqual([
      ['Icon', 'hover'],
      ['Tag', 'element'],
    ]);
  });

  it('unscrolled regions and rarely visited screens without element data are open exits', () => {
    const s = [screen('long', 'a', 5, { has_unseen_scroll: true, regions_seen: [0, 1] }), screen('old', 'b', 1)];
    const t = scoreOpenExits(input({ screens: s, elements: [el('long', 'Go', { status: 'exit' })] }));
    expect(t.find((x) => x.kind === 'scroll')).toMatchObject({ screen_id: 'long', region_band: 2 });
    expect(t.find((x) => x.kind === 'screen')).toMatchObject({ screen_id: 'old' });
  });

  it('nearby targets beat unreachable ones with otherwise equal scores', () => {
    const s = [screen('near', 'a', 2), screen('far', 'b', 2)];
    const t = scoreOpenExits(
      input({ screens: s, elements: [el('near', 'Go'), el('far', 'Go')], current_screen_id: 'x', distance: new Map([['near', 1]]) }),
    );
    expect(t[0]!.screen_id).toBe('near');
    expect(t[0]!.score).toBeGreaterThan(t[1]!.score);
  });
});

describe('shortlist', () => {
  const screens = Array.from({ length: 8 }, (_, i) => screen(`s${i}`, `area${i % 4}`, i));
  const elements = screens.flatMap((s) => ['A', 'B', 'C'].map((l) => el(s.id, l)));

  it('returns ~5 targets, at most 2 per screen, best first, each with a reason', () => {
    const r = shortlist(input({ screens, elements }));
    expect(r.targets).toHaveLength(5);
    const perScreen = new Map<string, number>();
    for (const t of r.targets) perScreen.set(t.screen_id, (perScreen.get(t.screen_id) ?? 0) + 1);
    expect(Math.max(...perScreen.values())).toBeLessThanOrEqual(2);
    expect(r.targets.map((t) => t.score)).toEqual([...r.targets.map((t) => t.score)].sort((a, b) => b - a));
    expect(r.targets.every((t) => t.reason.length > 0 && !t.random)).toBe(true);
    expect(r.open_exits).toBe(24);
  });

  it('never offers a target another agent holds', () => {
    const top = shortlist(input({ screens, elements })).targets[0]!;
    const r = shortlist(input({ screens, elements, claimed_targets: new Set([top.target_id]) }));
    expect(r.targets.map((t) => t.target_id)).not.toContain(top.target_id);
  });

  it('random share: about 20% of slots are score-weighted random draws, reproducible per seed', () => {
    let random = 0;
    let slots = 0;
    for (let i = 0; i < 400; i++) {
      const r = shortlist(input({ screens, elements, cfg: { ...DEFAULT_FRONTIER }, rng: seededRng(`seed${i}`) }));
      random += r.targets.filter((t) => t.random).length;
      slots += r.targets.length;
    }
    expect(random / slots).toBeGreaterThan(0.15);
    expect(random / slots).toBeLessThan(0.25);
    const a = shortlist(input({ screens, elements, cfg: { ...DEFAULT_FRONTIER }, rng: seededRng('same') }));
    const b = shortlist(input({ screens, elements, cfg: { ...DEFAULT_FRONTIER }, rng: seededRng('same') }));
    expect(a).toEqual(b);
  });
});

describe('diversity brake (spec §21.8)', () => {
  const screens = [screen('t1', 'tasks', 0), screen('t2', 'tasks', 0), screen('m1', 'members', 9)];
  const elements = [el('t1', 'A'), el('t1', 'B'), el('t2', 'A'), el('m1', 'A')];

  it('an area above 25% of the agent steps: the shortlist only holds other areas', () => {
    const area_steps = new Map([
      ['tasks', 5],
      ['members', 9],
      ['board', 6],
    ]);
    const r = shortlist(input({ screens, elements, area_steps }));
    expect(r.brake).toEqual({ area: 'members', share: 9 / 20 });
    // members and board are over 25%: only tasks (25% exactly is not over) is offered.
    expect(new Set(r.targets.map((t) => t.area))).toEqual(new Set(['tasks']));
    const r2 = shortlist(
      input({
        screens,
        elements,
        area_steps: new Map([
          ['tasks', 14],
          ['members', 3],
          ['board', 3],
          ['x', 3],
        ]),
      }),
    );
    expect(r2.brake?.area).toBe('tasks');
    expect(new Set(r2.targets.map((t) => t.area))).toEqual(new Set(['members']));
  });

  it('"Task" and "Tasks" are one area: their steps add up and neither is offered while braked', () => {
    // R2: the list screens were "tasks", the record screens "task"; each alone stayed under the limit, and the
    // shortlist kept sending the agent from the braked list to the records.
    const mixed = [screen('t1', 'tasks', 0), screen('d1', 'Task', 0), screen('m1', 'members', 9)];
    const els = [el('t1', 'A'), el('d1', 'Edit'), el('m1', 'A')];
    const area_steps = new Map([
      ['tasks', 6],
      ['Task', 4],
      ['members', 5],
      ['board', 5],
      ['settings', 5],
      ['reports', 5],
    ]);
    expect(mergeAreas(area_steps).get('tasks')).toBe(10);
    const r = shortlist(input({ screens: mixed, elements: els, area_steps }));
    expect(r.brake).toEqual({ area: 'tasks', share: 10 / 30 });
    expect(new Set(r.targets.map((t) => t.area))).toEqual(new Set(['members']));
  });

  it('a mission is never braked out of the area its goal names; other areas still are', () => {
    // Dogfood: both missions were pushed out of the one area they were sent to test and reached no verdict.
    const area_steps = new Map([
      ['tasks', 5],
      ['members', 9],
      ['board', 6],
    ]);
    const r = shortlist(input({ screens, elements, area_steps, brake_exempt: new Set(['member']) }));
    expect(r.brake?.area).toBe('board');
    expect(r.targets.some((t) => t.area === 'members')).toBe(true);
    expect(brakeOf(new Map([['members', 20]]), DEFAULT_FRONTIER, new Set(['member']))).toBeNull();
  });

  it('missionAreas: the map areas a goal names, as whole words, plural or not', () => {
    const areas = ['Tasks', 'Members', 'Settings', 'Team Members', 'Board'];
    expect(missionAreas('Try to break filtering on the task list', areas)).toEqual(new Set(['task']));
    expect(missionAreas('Check Settings > Secrets and the team members page', areas)).toEqual(
      new Set(['setting', 'member', 'team member']),
    );
    expect(missionAreas('Look around the dashboard', areas)).toEqual(new Set());
    // Whole words only: "keyboard" is not the Board area.
    expect(missionAreas('Use only the keyboard', areas)).toEqual(new Set());
  });

  it('waits for enough steps, and never empties the shortlist', () => {
    expect(brakeOf(new Map([['tasks', 3]]), DEFAULT_FRONTIER)).toBeNull();
    const r = shortlist(input({ screens: [screens[0]!], elements: [elements[0]!], area_steps: new Map([['tasks', 20]]) }));
    expect(r.brake?.area).toBe('tasks');
    expect(r.targets).toHaveLength(1);
  });
});
