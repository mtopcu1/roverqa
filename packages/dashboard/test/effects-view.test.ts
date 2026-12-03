// What an act did, for people: region kinds, frame boxes, the "What changed" timings and the lead link.
import { type ActEffect, InputId, type SessionEffects } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  effectsByStep,
  effectTimings,
  leadHref,
  legendKinds,
  outcomeText,
  regionBox,
  regionKind,
  regionsOn,
  sinceActed,
} from '../src/data/effects-view.js';

const img = { sha256: 'a'.repeat(64), mime: 'image/png' as const, width: 1000, height: 500, masked: false };

function effect(over: Partial<ActEffect> = {}): ActEffect {
  return {
    input_id: InputId.parse('inp_t0000001'),
    step_id: 'stp_t0000001',
    seq: 4,
    summary: 'Removed the row',
    outcome: 'local',
    settle: 'settled',
    confidence: { score: 0.9, reason_code: 'identity_match:0.9' },
    lead_ids: [],
    before: img,
    after: img,
    regions: [
      { kind: 'clicked', frame: 'before', rect: { left: 10, top: 10, width: 20, height: 20 }, label: 'Delete', element_id: null },
      { kind: 'removed', frame: 'before', rect: { left: 0, top: 50, width: 500, height: 40 }, label: null, element_id: null },
      { kind: 'flashed', frame: 'after', rect: { left: 0, top: 0, width: 10, height: 10 }, label: null, element_id: null },
    ],
    records: [],
    timings: {
      acted_at: '2026-12-01T10:00:00.000Z',
      first_reaction_at: '2026-12-01T10:00:00.140Z',
      settled_at: '2026-12-01T10:00:01.450Z',
    },
    elements: [],
    ...over,
  };
}

describe('effects view', () => {
  it('draws the four known region kinds and anything else as "other"', () => {
    expect(['clicked', 'removed', 'changed', 'new', 'flashed'].map(regionKind)).toEqual(['clicked', 'removed', 'changed', 'new', 'other']);
    expect(legendKinds(effect())).toEqual(['clicked', 'removed', 'other']);
    expect(regionsOn(effect(), 'before')).toHaveLength(2);
  });

  it('places a region as percentages of the frame, clamped to it', () => {
    expect(regionBox({ left: 100, top: 50, width: 250, height: 100 }, img)).toEqual({
      left: '10%',
      top: '10%',
      width: '25%',
      height: '20%',
    });
    expect(regionBox({ left: -5, top: 0, width: 2000, height: 10 }, img).width).toBe('100%');
    expect(regionBox({ left: -5, top: 0, width: 2000, height: 10 }, img).left).toBe('0%');
  });

  it('keys effects by step and is empty while the engine does not offer them', () => {
    const view: SessionEffects = { available: true, unavailable: null, items: [effect(), effect({ step_id: null, seq: 5 })] };
    expect([...effectsByStep(view).keys()]).toEqual(['stp_t0000001']);
    expect(effectsByStep({ available: false, unavailable: 'not_offered', items: [] }).size).toBe(0);
    expect(effectsByStep(undefined).size).toBe(0);
  });

  it('times the reaction and the settle after the input', () => {
    expect(sinceActed('2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.140Z')).toBe('+140 ms');
    expect(sinceActed('2026-12-01T10:00:00.000Z', '2026-12-01T10:00:01.450Z')).toBe('+1.4 s');
    expect(sinceActed('2026-12-01T10:00:00.000Z', '2026-12-01T10:00:12.000Z')).toBe('+12 s');
    expect(sinceActed('2026-12-01T10:00:00.000Z', null)).toBeNull();
    expect(effectTimings(effect()).map((t) => t.value)).toEqual(['0 ms', '+140 ms', '+1.4 s']);
  });

  it('says when the reaction was only looked at later, and when nothing reacted', () => {
    const later = effect({ timings: { ...effect().timings, first_look_at: '2026-12-01T10:00:00.140Z' } });
    expect(effectTimings(later)[1]?.note).toMatch(/at the latest/);
    const none = effect({
      settle: 'no_reaction',
      timings: { acted_at: effect().timings.acted_at, first_reaction_at: null, settled_at: null },
    });
    expect(effectTimings(none).map((t) => t.value)).toEqual(['0 ms', 'none seen', 'no after frame']);
  });

  it('names the outcome and links a lead into Leads', () => {
    expect(outcomeText('exit')).toBe('Left the screen');
    expect(outcomeText(null)).toBeNull();
    expect(leadHref('led_a/b')).toBe('/leads?lead=led_a%2Fb');
  });
});
