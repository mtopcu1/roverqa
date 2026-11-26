import { describe, expect, it } from 'vitest';
import { PERSONA_AVATARS, Persona, PRESET_PERSONA_IDS, presetPersonas } from '../src/index.js';

describe('preset cast', () => {
  it('is ten valid personas, one per picture, with habits and a tagline', () => {
    const cast = presetPersonas();
    expect(cast).toHaveLength(10);
    for (const p of cast) {
      expect(Persona.parse(p)).toEqual(p);
      expect(p.hints.length).toBeGreaterThanOrEqual(3);
      expect(p.tagline).toMatch(/^\d+ · /);
      expect(p.system_prompt.split(/(?<=\.)\s/).length).toBeGreaterThanOrEqual(2);
    }
    expect(new Set(cast.map((p) => p.avatar))).toEqual(new Set(PERSONA_AVATARS));
    expect(new Set(PRESET_PERSONA_IDS).size).toBe(10);
  });

  it('has two adversarial personas (fine steps): the toddler and the saboteur', () => {
    const fine = presetPersonas()
      .filter((p) => p.act_granularity === 'fine')
      .map((p) => p.avatar);
    expect(fine).toEqual(['toddler', 'saboteur']);
  });

  it('returns fresh copies', () => {
    const a = presetPersonas();
    a[0]!.hints.push('x');
    expect(presetPersonas()[0]!.hints).not.toContain('x');
  });

  it('old personas without picture or tagline still load', () => {
    expect(Persona.parse({ id: 'per_old1', name: 'Old', system_prompt: 'Hi.' })).toMatchObject({ avatar: null, tagline: '' });
  });
});
