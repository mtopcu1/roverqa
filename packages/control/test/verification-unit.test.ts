// Verification pipeline, pure parts: route hops located by content description, no browser Back, the trigger's
// from-screen, the sign-in setup, sighting clusters and path-source rotation.
import type { Finding, Step } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { nextPathSource, sightingOf } from '../src/findings/flow.js';
import { buildCandidatePath, fullRecordedPath, setupPath } from '../src/findings/repro-layers.js';
import { flowEntryAction, fromScreen, NoRouteError, routeSteps } from '../src/findings/repro-plan.js';
import { fixtures } from './helpers/env.js';

// ses_run1a1: look on sign-in, sign in (→ board), Projects, Board, search + open a task, Back, Board, Tasks, Board, Tasks.
const steps: Step[] = fixtures()
  .steps.filter((s) => s.session_id === 'ses_run1a1')
  .sort((a, b) => a.seq - b.seq)
  .slice(0, 10);

type Hop = { transition_id: string; from_screen_id: string; to_screen_id: string; action: string; replay: Record<string, unknown>[] };
const hop = (from: string, to: string, replay: Record<string, unknown>[] = []): Hop => ({
  transition_id: `trn_${from.slice(4)}${to.slice(4)}`,
  from_screen_id: from,
  to_screen_id: to,
  action: `go to ${to.slice(4)}`,
  replay,
});

describe('route hops', () => {
  it('carry the transition’s recorded entries as content-described actions, never positions', () => {
    const memory = {
      route: () => ({
        path: [hop('scr_board', 'scr_tasks', [{ aiTap: '', locate: 'Tasks link in the sidebar' }])],
        from_start: false,
      }),
    };
    const [s] = routeSteps(memory, 'scr_board', 'scr_tasks');
    expect(s).toMatchObject({ role: 'route', transition_id: 'trn_boardtasks', expected_screen_id: 'scr_tasks' });
    expect(s!.actions).toEqual([
      { action_type: 'Tap', center: null, text: null, key: null, scroll: null, locate_prompt: 'Tasks link in the sidebar' },
    ]);
  });

  it('regression: a hop whose entries cannot be expressed has no actions (an AI step), not a half path', () => {
    const memory = {
      route: () => ({ path: [hop('scr_board', 'scr_tasks', [{ aiTap: '' }, { aiAssert: 'x' }])], from_start: false }),
    };
    expect(routeSteps(memory, 'scr_board', 'scr_tasks')[0]!.actions).toEqual([]);
  });

  it('flow entries: keys, typing and scrolls need no target; clicks do', () => {
    expect(flowEntryAction({ aiKeyboardPress: '', keyName: 'Escape' })).toMatchObject({ action_type: 'KeyboardPress', key: 'Escape' });
    expect(flowEntryAction({ aiInput: '', value: '{{cred:demo}}', locate: 'Email field' })).toMatchObject({
      action_type: 'Input',
      text: '{{cred:demo}}',
      locate_prompt: 'Email field',
    });
    expect(flowEntryAction({ aiScroll: '', direction: 'up', distance: 300 })).toMatchObject({
      action_type: 'Scroll',
      scroll: { direction: 'up', distance_px: 300 },
      locate_prompt: null,
    });
    expect(flowEntryAction({ aiTap: '' })).toBeNull();
    expect(flowEntryAction({ aiTap: 'Save button in the dialog footer' })?.locate_prompt).toBe('Save button in the dialog footer');
  });

  it('ask the map without browser Back', () => {
    const seen: unknown[] = [];
    const memory = {
      route: (_p: unknown, opts?: unknown) => {
        seen.push(opts);
        return { path: [hop('scr_tasks', 'scr_board')], from_start: false };
      },
    };
    routeSteps(memory, 'scr_tasks', 'scr_board');
    expect(seen).toEqual([{ noBack: true }]);
  });

  it('a route that only exists from app start is no route in the middle of a path', () => {
    const memory = { route: () => ({ path: [hop('scr_signin', 'scr_board')], from_start: true }) };
    expect(() => routeSteps(memory, 'scr_tasks', 'scr_board')).toThrow(NoRouteError);
    // From app start it is the route.
    expect(routeSteps(memory, null, 'scr_board')).toHaveLength(1);
  });
});

describe('the trigger', () => {
  it('carries the recorded from-screen (the screen before it), with its dHash', () => {
    const trigger = steps.at(-1)!;
    const before = steps.at(-2)!;
    const full = fullRecordedPath(steps, () => 'abcdef0123456789');
    expect(full.at(-1)!.from_screen).toEqual({
      screen_id: before.screen_at_capture.screen_id,
      name: before.screen_at_capture.name,
      phash: 'abcdef0123456789',
    });
    expect(fromScreen(steps, trigger, null)?.screen_id).toBe(before.screen_at_capture.screen_id);
  });

  it('layer 1 routes to the trigger’s from-screen, not to the screen it led to', () => {
    const targets: string[] = [];
    const memory = {
      route: ({ to_screen_id }: { from_screen_id: string | null; to_screen_id: string }) => {
        targets.push(to_screen_id);
        return { path: [hop('scr_projects', to_screen_id)], from_start: false };
      },
    };
    const r = buildCandidatePath({ steps, memory, phashOf: null });
    const trigger = r.path!.at(-1)!;
    expect(targets.at(-1)).toBe(trigger.from_screen!.screen_id);
    expect(targets.at(-1)).not.toBe(trigger.expected_screen_id);
  });

  it('regression: no route is a reason ("no route"), never an empty-action route step', () => {
    const memory = {
      route: () => {
        throw new Error('not routable');
      },
    };
    const r = buildCandidatePath({ steps, memory, phashOf: null });
    expect(r.path).toBeNull();
    expect(r.note).toMatch(/^no route: /);
  });
});

describe('sign-in setup', () => {
  it('is the recorded preamble, performed after every reset; never the trigger', () => {
    const setup = setupPath(steps, null);
    expect(setup.map((s) => s.role)).toEqual(['preamble', 'preamble']);
    expect(setup.some((s) => s.trigger)).toBe(false);
    expect(setup[0]!.actions!.some((a) => a.action_type === 'Input')).toBe(true);
  });
});

describe('sighting clusters', () => {
  const f = {
    id: 'fnd_head1',
    reported_session_id: 'ses_a',
    reported_step_id: 'stp_a',
    reported_at: '2026-11-25T10:00:00.000Z',
    symptom_check: 'Is the upper number in "Showing X–Y of Z" larger than Z?',
    symptom_kind: 'static',
  } as Finding;

  it('a finding’s own report is its first sighting', () => {
    expect(sightingOf(f, 'first', null)).toEqual({
      finding_id: 'fnd_head1',
      session_id: 'ses_a',
      step_id: 'stp_a',
      reported_at: '2026-11-25T10:00:00.000Z',
      symptom_check: f.symptom_check,
      symptom_kind: 'static',
      rule: 'first',
      score: null,
    });
  });

  it('inconclusive retries rotate the recording the paths are built from', () => {
    const sightings = ['fnd_head1', 'fnd_two22', 'fnd_three'].map((id) => ({ ...sightingOf(f, 'semantic', 0.9), finding_id: id }));
    expect(nextPathSource({ id: f.id, sightings, path_source: null })).toBe('fnd_two22');
    expect(nextPathSource({ id: f.id, sightings, path_source: 'fnd_two22' })).toBe('fnd_three');
    expect(nextPathSource({ id: f.id, sightings, path_source: 'fnd_three' })).toBeNull();
    expect(nextPathSource({ id: f.id, sightings: [], path_source: null })).toBeNull();
  });
});
