import { readFileSync } from 'node:fs';
import { PERSONA_AVATARS, Persona, type PersonaStats, presetPersonas } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  AVATARS,
  countsLine,
  initials,
  missingPresets,
  personaIdFor,
  screenOf,
  statusLine,
  styleOf,
  topFinder,
} from '../src/data/personas.js';

const stat = (persona_id: string, patch: Partial<PersonaStats> = {}): PersonaStats => ({
  persona_id,
  runs: 0,
  bugs_found: 0,
  last_run_at: null,
  running: false,
  recent_findings: [],
  ...patch,
});
const NOW = Date.parse('2026-11-26T12:00:00.000Z');

describe('pictures', () => {
  it('every preset key has its SVG and alt text in public/avatars', () => {
    for (const k of PERSONA_AVATARS) {
      expect(AVATARS[k].src).toBe(`/avatars/${k}.svg`);
      expect(AVATARS[k].alt.length).toBeGreaterThan(5);
      expect(readFileSync(new URL(`../public/avatars/${k}.svg`, import.meta.url), 'utf8')).toContain('<svg');
    }
  });

  it('falls back to initials', () => {
    expect(initials('Walter')).toBe('W');
    expect(initials('keyboard only user')).toBe('KO');
    expect(initials('  ')).toBe('?');
  });
});

describe('cards', () => {
  it('style follows act granularity', () => {
    expect(styleOf({ act_granularity: 'fine' })).toBe('adversarial');
    expect(styleOf({ act_granularity: 'coarse' })).toBe('explorer');
  });

  it('status: running now beats the last run; never run without any', () => {
    expect(statusLine(stat('per_a', { running: true, last_run_at: '2026-11-26T10:00:00.000Z' }), NOW)).toEqual({
      text: 'running now',
      running: true,
    });
    expect(statusLine(stat('per_a', { last_run_at: '2026-11-26T10:00:00.000Z' }), NOW).text).toBe('last run 2 h ago');
    expect(statusLine(undefined, NOW).text).toBe('never run');
  });

  it('counts read naturally', () => {
    expect(countsLine(stat('per_a', { runs: 4, bugs_found: 3 }))).toBe('4 runs · 3 bugs found');
    expect(countsLine(stat('per_a', { runs: 1, bugs_found: 1 }))).toBe('1 run · 1 bug found');
    expect(countsLine(undefined)).toBe('0 runs · 0 bugs found');
  });

  it('top finder: most bugs, first on a tie, none without bugs', () => {
    const P = presetPersonas().slice(0, 3);
    expect(topFinder(P, [stat(P[1]!.id, { bugs_found: 2 }), stat(P[2]!.id, { bugs_found: 2 })])).toEqual({ name: P[1]!.name, bugs: 2 });
    expect(topFinder(P, [stat(P[0]!.id)])).toBeNull();
  });

  it('screen chips match the preset sizes, anything else is custom', () => {
    expect(screenOf({ width: 390, height: 844 })).toBe('phone');
    expect(screenOf({ width: 820, height: 1180 })).toBe('tablet');
    expect(screenOf({ width: 1366, height: 768 })).toBe('custom');
  });
});

describe('new persona', () => {
  it('offers the presets that are not in the project', () => {
    const have = [presetPersonas()[0]!, Persona.parse({ id: 'per_mine', name: 'Mine', system_prompt: 'x' })];
    const missing = missingPresets(have);
    expect(missing).toHaveLength(9);
    expect(missing.map((p) => p.id)).not.toContain(have[0]!.id);
  });

  it('makes an id from the name', () => {
    expect(personaIdFor('New persona', [])).toBe('per_newpersona');
    expect(personaIdFor('New persona', ['per_newpersona'])).toBe('per_newpersona2');
    expect(personaIdFor('Ö', [])).toBe('per_xxxx');
  });
});
