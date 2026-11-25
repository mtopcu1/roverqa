// Map views: label rule, overlays as badges, area swimlanes, flow lanes with loops.
import type { Screen } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  foldTransitions,
  journeyLanes,
  laneSteps,
  layoutScreens,
  loopLevels,
  overlayLabel,
  overlayParents,
  reproLane,
  screenLabel,
} from '../src/data/derive.js';
import { loadBundle } from './load.js';

const b = loadBundle();
const key = (area: string, kind: Screen['identity_key']['kind'], overlay: string | null = null) => ({ area, kind, overlay });

describe('screen labels', () => {
  it('a generic kind shows just the area, never a double noun', () => {
    expect(screenLabel({ name: 'Board › Dashboard', identity_key: key('board', 'dashboard') })).toEqual({
      chip: null,
      main: 'Board',
      full: 'Board',
    });
    expect(screenLabel({ name: 'Tasks › List', identity_key: key('tasks', 'list') }).full).toBe('Tasks');
    expect(screenLabel({ name: 'Settings › Settings', identity_key: key('settings', 'settings') }).full).toBe('Settings');
    expect(screenLabel({ name: 'Board › Dashboard (2)', identity_key: key('board', 'dashboard') }).main).toBe('Dashboard (2)');
  });
  it('a specific kind keeps the area as a chip', () => {
    expect(screenLabel({ name: 'Projects › Detail', identity_key: key('projects', 'detail') })).toEqual({
      chip: 'Projects',
      main: 'Detail',
      full: 'Projects · Detail',
    });
    expect(screenLabel({ name: 'Projects › Error', identity_key: key('projects', 'error') }).full).toBe('Projects · Error');
  });
  it('custom names stay; the chip only when the name does not start with the area', () => {
    expect(screenLabel({ name: 'Board overview', identity_key: key('board', 'dashboard') })).toEqual({
      chip: null,
      main: 'Board overview',
      full: 'Board overview',
    });
    expect(screenLabel({ name: 'Sign in', identity_key: key('sign in', 'auth') }).full).toBe('Sign in');
    expect(screenLabel({ name: 'Home', identity_key: key('board', 'dashboard') }).full).toBe('Board · Home');
  });
  it('overlays label as badges and drop the overlay from the parent label', () => {
    expect(overlayLabel({ name: 'Board › Dashboard › new task', identity_key: key('board', 'dashboard', 'new task') })).toBe('+ New task');
    expect(overlayLabel({ name: 'Members › Invite dialog', identity_key: key('members', 'dialog', 'invite member') })).toBe(
      '+ Invite dialog',
    );
    expect(screenLabel({ name: 'Board › Dashboard › new task', identity_key: key('board', 'dashboard', 'new task') }).full).toBe('Board');
  });
});

describe('screens view', () => {
  const parents = overlayParents(b.screens, b.transitions);
  it('every overlay screen becomes a badge of an overlay-free parent', () => {
    const overlays = b.screens.filter((s) => s.identity_key.overlay);
    expect(overlays.length).toBe(4);
    for (const o of overlays) {
      const p = b.screens.find((s) => s.id === parents.get(o.id));
      expect(p, o.name).toBeDefined();
      expect(p!.identity_key.overlay).toBeNull();
    }
    expect(parents.get('scr_memberinvite')).toBe('scr_members');
  });
  it('folded edges never point at an overlay and have no self-loops', () => {
    const edges = foldTransitions(b.transitions, parents);
    for (const e of edges) {
      expect(parents.has(e.from) || parents.has(e.to)).toBe(false);
      expect(e.from).not.toBe(e.to);
    }
    expect(new Set(edges.map((e) => e.id)).size).toBe(edges.length);
  });
  it('one swimlane row per area, cards do not overlap, a first-reach tree spans the reachable screens', () => {
    const cards = b.screens.filter((s) => !parents.has(s.id));
    const edges = foldTransitions(b.transitions, parents);
    const l = layoutScreens(cards, edges, { labelWidth: 100, colWidth: 200 });
    expect(l.root).toBe('scr_signin');
    expect(l.areas.map((a) => a.area).sort()).toEqual([...new Set(cards.map((s) => s.identity_key.area))].sort());
    expect(l.areas[0]!.area).toBe('sign in');
    expect(l.positions.size).toBe(cards.length);
    expect(new Set([...l.positions.values()].map((p) => `${p.x},${p.y}`)).size).toBe(cards.length);
    for (const s of cards) {
      const lane = l.areas.find((a) => a.area === s.identity_key.area)!;
      const p = l.positions.get(s.id)!;
      expect(p.y).toBeGreaterThanOrEqual(lane.y);
      expect(p.y).toBeLessThan(lane.y + lane.height);
    }
    // A screen sits right of the screen that first led to it.
    for (const [child, parent] of l.parentOf) expect(l.positions.get(child)!.x).toBeGreaterThan(l.positions.get(parent)!.x);
    expect(l.treeEdges.size).toBe(l.parentOf.size);
    expect(l.parentOf.has('scr_signin')).toBe(false);
  });
});

describe('flows view', () => {
  const name = (id: string) => ({ a: 'Sign in', b: 'Board', c: 'Projects', d: 'Detail' })[id] ?? id;
  const seq = (ids: string) => [...ids].map((c, i) => ({ screen_id: c, step_id: `s${i}` }));
  it('a return to an earlier screen is a loop with its label; to the first screen it is "loop to start"', () => {
    const { steps, loops } = laneSteps(seq('abbcdbca'), name);
    expect(steps.map((s) => s.screen_id).join('')).toBe('abcdbca');
    expect(loops).toEqual([
      { from: 4, to: 1, label: 'back to Board · step 2' },
      { from: 5, to: 2, label: 'back to Projects · step 3' },
      { from: 6, to: 0, label: 'loop to start' },
    ]);
  });
  it('overlapping loops stack on higher arcs', () => {
    const { loops } = laneSteps(seq('abcbca'), name);
    // b@3→1, c@4→2 overlap; a@5→0 spans both.
    expect(loopLevels(loops)).toEqual([0, 1, 2]);
    expect(
      loopLevels([
        { from: 2, to: 1, label: '' },
        { from: 4, to: 3, label: '' },
      ]),
    ).toEqual([0, 0]);
  });
  it('journeys: one lane per session (cut at route_to), with loops back to the board', () => {
    const known = new Set(b.screens.map((s) => s.id));
    const lanes = journeyLanes(b.steps, known, (id) => b.screens.find((s) => s.id === id)!.name);
    expect(lanes.length).toBeGreaterThan(0);
    const first = lanes.find((l) => l.session_id === 'ses_run1a1')!;
    expect(first.steps[0]!.screen_id).toBe('scr_signin');
    expect(first.loops.some((l) => l.label.startsWith('back to Board overview'))).toBe(true);
    const routed = journeyLanes(
      [
        ...seq('abc').map((s, i) => ({
          id: `x${i}`,
          session_id: 'ses_x',
          seq: i + 1,
          tool: 'act' as const,
          screen_at_capture: { screen_id: s.screen_id },
        })),
        ...seq('cdb').map((s, i) => ({
          id: `y${i}`,
          session_id: 'ses_x',
          seq: i + 4,
          tool: (i === 0 ? 'route_to' : 'act') as 'act',
          screen_at_capture: { screen_id: s.screen_id },
        })),
      ] as unknown as Parameters<typeof journeyLanes>[0],
      new Set('abcd'),
      name,
    );
    expect(routed.map((l) => l.steps.map((s) => s.screen_id).join(''))).toEqual(['abc', 'cdb']);
  });
  it('a finding repro path is a lane', () => {
    const f = b.findings.find((x) => x.id === 'fnd_tb0002')!;
    const lane = reproLane(f, new Set(b.screens.map((s) => s.id)), (id) => id)!;
    expect(lane.kind).toBe('repro');
    // Its short (recorded-cause) path: the delete is the cause, so it stays in.
    expect(lane.steps.map((s) => s.screen_id)).toEqual(['scr_board', 'scr_tasks', 'scr_taskdelete', 'scr_tasks', 'scr_tasksempty']);
    expect(reproLane(b.findings.find((x) => x.id === 'fnd_tb0003')!, new Set(), (id) => id)).toBeNull();
  });
});
