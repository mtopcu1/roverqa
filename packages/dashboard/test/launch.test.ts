import { DEFAULT_MISSION_TIMEOUT_MINUTES, Persona, type Run } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { parseLaunchParam } from '../src/components/launch/open.js';
import {
  agentCount,
  detectMode,
  draftFromRun,
  durationLabel,
  estimateMinutes,
  freshDraft,
  type LaunchDraft,
  launchProblem,
  missionGoal,
  personaBlurb,
  toFleet,
} from '../src/data/launch.js';

const persona = (id: string, system_prompt = 'You are a careful user. You read everything.') =>
  Persona.parse({ id, name: id, system_prompt });
const P = [persona('per_alpha'), persona('per_bravo'), persona('per_charlie')];
const draft = (patch: Partial<LaunchDraft>): LaunchDraft => ({ ...freshDraft(P, null), ...patch });

describe('what the text means', () => {
  it('empty is explore, one sentence a mission, several lines a changelog', () => {
    expect(detectMode('')).toBe('explore');
    expect(detectMode('   \n  \n')).toBe('explore');
    expect(detectMode('Try to break filtering on the task list')).toBe('mission');
    expect(detectMode('  one line with blank lines around\n\n')).toBe('mission');
    expect(detectMode('- New filter for assignee\n- Invite dialog validates email')).toBe('changelog');
    expect(detectMode('Fixed login\r\nAdded export')).toBe('changelog');
  });

  it('takes the bullet off a one-line goal', () => {
    expect(missionGoal('- check the invite dialog ')).toBe('check the invite dialog');
  });

  it('a picked mode wins over the detected one', () => {
    const fleet = toFleet(draft({ text: 'some note', override: 'explore', who: { per_alpha: 1 } }), P);
    expect(fleet[0]!.mode.kind).toBe('discovery');
  });
});

describe('the fleet a draft becomes', () => {
  it('explore: every checked persona with its count, for the picked duration', () => {
    const fleet = toFleet(draft({ who: { per_bravo: 2, per_alpha: 1 }, minutes: 60 }), P);
    expect(fleet.map((f) => [f.persona_id, f.count])).toEqual([
      ['per_alpha', 1],
      ['per_bravo', 2],
    ]);
    expect(fleet[0]!.mode).toEqual({ kind: 'discovery', end: { kind: 'duration', minutes: 60 }, randomness: 0.2 });
    expect(agentCount(fleet)).toBe(3);
  });

  it('explore until stopped ends by hand', () => {
    const fleet = toFleet(draft({ minutes: null }), P);
    expect(fleet[0]!.mode).toMatchObject({ end: { kind: 'manual' } });
  });

  it('mission: the sentence is the goal, with the default timeout', () => {
    const fleet = toFleet(draft({ text: 'Invite a member and change their role' }), P);
    expect(fleet[0]!.mode).toEqual({
      kind: 'mission',
      goal: 'Invite a member and change their role',
      timeout_minutes: DEFAULT_MISSION_TIMEOUT_MINUTES,
      no_timeout_acknowledged: false,
    });
  });

  it('changelog: one entry per mission per persona, blank missions skipped', () => {
    const fleet = toFleet(draft({ text: 'a\nb', missions: ['Check: a', ' ', 'Check: b'], who: { per_alpha: 1, per_bravo: 1 } }), P);
    expect(fleet.map((f) => `${f.persona_id}:${f.mode.kind === 'mission' ? f.mode.goal : ''}`)).toEqual([
      'per_alpha:Check: a',
      'per_alpha:Check: b',
      'per_bravo:Check: a',
      'per_bravo:Check: b',
    ]);
  });

  it('extra lines add other personas doing other things; unknown personas are dropped', () => {
    const fleet = toFleet(
      draft({
        who: { per_alpha: 1, per_gone: 3 },
        lines: [
          { key: 1, persona_id: 'per_charlie', kind: 'mission', goal: 'Export a report', minutes: 30, count: 2 },
          { key: 2, persona_id: 'per_bravo', kind: 'explore', goal: '', minutes: 15, count: 1 },
        ],
      }),
      P,
    );
    expect(fleet.map((f) => [f.persona_id, f.mode.kind, f.count])).toEqual([
      ['per_alpha', 'discovery', 1],
      ['per_charlie', 'mission', 2],
      ['per_bravo', 'discovery', 1],
    ]);
  });

  it('says why it cannot launch', () => {
    expect(launchProblem(draft({ who: {} }), P)).toMatch(/persona/);
    expect(launchProblem(draft({ override: 'mission' }), P)).toMatch(/goal/);
    expect(launchProblem(draft({ text: 'a\nb', missions: [] }), P)).toMatch(/missions/);
    expect(launchProblem(draft({}), [])).toMatch(/persona/);
    expect(launchProblem(draft({}), P)).toBeNull();
  });
});

describe('starting selection', () => {
  it('is the last used one when its personas still exist, else the first persona ×1', () => {
    expect(freshDraft(P, { per_bravo: 2, per_gone: 1 }).who).toEqual({ per_bravo: 2 });
    expect(freshDraft(P, { per_gone: 1 }).who).toEqual({ per_alpha: 1 });
    expect(freshDraft(P, null)).toMatchObject({ text: '', override: null, minutes: 30, who: { per_alpha: 1 } });
    expect(freshDraft([], null).who).toEqual({});
  });
});

describe('Run again', () => {
  const run = (patch: Partial<Run>) => ({ fleet: [], changelog: null, ...patch }) as Pick<Run, 'fleet' | 'changelog'>;
  const disc = (minutes: number | null) => ({
    kind: 'discovery' as const,
    end: minutes === null ? { kind: 'manual' as const } : { kind: 'duration' as const, minutes },
    randomness: 0.15,
  });
  const mis = (goal: string) => ({ kind: 'mission' as const, goal, timeout_minutes: 30, no_timeout_acknowledged: false });

  it('brings back an explore run with its personas, counts and duration', () => {
    const d = draftFromRun(
      run({
        fleet: [
          { persona_id: 'per_alpha', count: 2, mode: disc(60) },
          { persona_id: 'per_bravo', count: 1, mode: disc(60) },
        ],
      }),
    );
    expect(d).toMatchObject({ override: 'explore', minutes: 60, who: { per_alpha: 2, per_bravo: 1 }, lines: [] });
    expect(toFleet(d, P).map((f) => [f.persona_id, f.count])).toEqual([
      ['per_alpha', 2],
      ['per_bravo', 1],
    ]);
  });

  it('brings back a mission, and other lines as extra lines', () => {
    const d = draftFromRun(
      run({
        fleet: [
          { persona_id: 'per_alpha', count: 1, mode: mis('Export a report') },
          { persona_id: 'per_bravo', count: 3, mode: disc(null) },
        ],
      }),
    );
    expect(d).toMatchObject({ text: 'Export a report', override: 'mission', who: { per_alpha: 1 } });
    expect(d.lines).toEqual([expect.objectContaining({ persona_id: 'per_bravo', kind: 'explore', minutes: null, count: 3 })]);
  });

  it('brings back a changelog run with its missions once each', () => {
    const d = draftFromRun(
      run({
        changelog: '- a\n- b',
        fleet: [
          { persona_id: 'per_alpha', count: 1, mode: mis('Check: a') },
          { persona_id: 'per_alpha', count: 1, mode: mis('Check: b') },
          { persona_id: 'per_bravo', count: 1, mode: mis('Check: a') },
        ],
      }),
    );
    expect(d).toMatchObject({
      text: '- a\n- b',
      override: 'changelog',
      missions: ['Check: a', 'Check: b'],
      who: { per_alpha: 1, per_bravo: 1 },
    });
  });
});

describe('labels and estimates', () => {
  it('formats durations', () => {
    expect([15, 30, 60, 120, 90, null].map(durationLabel)).toEqual(['15 min', '30 min', '1 h', '2 h', '1 h 30 min', 'Until stopped']);
  });

  it('estimates waves when agents outnumber slots', () => {
    const fleet = toFleet(draft({ who: { per_alpha: 5 }, minutes: 30 }), P);
    expect(estimateMinutes(fleet, 0, 5)).toBe(30);
    // 1 starts now, 4 wait for 2 usable slots: two more waves.
    expect(estimateMinutes(fleet, 4, 2)).toBe(90);
    expect(estimateMinutes(toFleet(draft({ minutes: null }), P), 0, 2)).toBeNull();
  });

  it('describes a persona by the first sentence of its prompt', () => {
    expect(personaBlurb(persona('per_xxxx', 'You are impatient.  You click fast.'))).toBe('You are impatient.');
    expect(personaBlurb(persona('per_yyyy', 'No full stop here'))).toBe('No full stop here');
  });

  it('reads the launch parameter', () => {
    expect(parseLaunchParam(null)).toBeNull();
    expect(parseLaunchParam('1')).toEqual({ kind: 'new' });
    expect(parseLaunchParam('run:run_abc')).toEqual({ kind: 'run', runId: 'run_abc' });
    expect(parseLaunchParam('persona:per_alpha')).toEqual({ kind: 'persona', personaId: 'per_alpha' });
  });
});
