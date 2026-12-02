// The Map's screen detail, for people: the tabs shown, an element's identity sources and pattern, a revisit's outlines,
// change groups and picker line, and the splitter's width (clamped, remembered in this browser).
import type { Revisit, RevisitChange } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  changeGroups,
  changeRegion,
  clampSide,
  detailTab,
  elementHref,
  patternText,
  readSideWidth,
  revisitBoxes,
  revisitChangeText,
  revisitKinds,
  SIDE_WIDTH,
  saveSideWidth,
  sourceLabel,
  stepHref,
} from '../src/data/screen-detail-view.js';

const img = { sha256: 'a'.repeat(64), mime: 'image/png' as const, width: 1000, height: 500, masked: false };
const rect = { left: 10, top: 20, width: 30, height: 40 };

function change(over: Partial<RevisitChange>): RevisitChange {
  return {
    kind: 'changed',
    element_id: null,
    label: 'Counter',
    last_rect: rect,
    this_rect: rect,
    detail: '3 → 2',
    explained_by: null,
    confidence: { score: 0.3, reason_code: 'no_cause' },
    ...over,
  };
}

const visit = (at: string) => ({ at, session_id: null, observation_id: null, image: img });
const revisit: Revisit = {
  id: 'rv_1',
  screen_id: 'scr_t0000001',
  last: visit('2026-12-01T09:00:00.000Z'),
  this: visit('2026-12-01T10:00:00.000Z'),
  changes: [
    change({ kind: 'vanished', label: 'Row', this_rect: null, detail: null }),
    change({ kind: 'new', label: 'Banner', last_rect: null, detail: null }),
    change({}),
    change({ kind: 'moved', label: 'Odd' }),
  ],
};

describe('screen detail view', () => {
  it('opens the tab the URL names when it is shown, the overview otherwise', () => {
    expect(detailTab('elements', ['overview', 'elements'])).toBe('elements');
    expect(detailTab('revisits', ['overview', 'elements'])).toBe('overview');
    expect(detailTab(null, ['overview', 'elements', 'revisits'])).toBe('overview');
  });

  it('names where each identity part comes from and words a learned pattern', () => {
    expect(['ocr', 'agent_description', 'fingerprint', 'nesting', 'layout_slot'].map(sourceLabel)).toEqual([
      'Text on screen (OCR)',
      'Agent description',
      'Visual fingerprint',
      'Nesting',
      'layout slot',
    ]);
    expect(patternText({ effect: 'removes its row', seen: 12, agreeing: 12 })).toBe('Removes its row: 12 of 12');
  });

  it('links a step only when the act has one, and an element to its screen', () => {
    expect(stepHref('ses_a', 'stp_b')).toBe('/runs?session=ses_a&step=stp_b');
    expect(stepHref(null, 'stp_b')).toBeNull();
    expect(elementHref('scr_a', 'el_x')).toBe('/map?screen=scr_a&tab=elements&element=el_x');
  });

  it('outlines vanished on the last visit and new on this one, changed on both, the picked one highlighted', () => {
    expect(changeRegion('vanished')).toBe('removed');
    expect(changeRegion('moved')).toBe('other');
    expect(revisitBoxes(revisit, 'last', null).map((b) => b.kind)).toEqual(['removed', 'changed', 'other']);
    expect(revisitBoxes(revisit, 'this', 1).map((b) => [b.kind, b.active])).toEqual([
      ['new', true],
      ['changed', false],
      ['other', false],
    ]);
    expect(revisitKinds(revisit)).toEqual(['new', 'removed', 'changed', 'other']);
  });

  it('groups the changes as new, vanished, changed and other, leaving out empty groups', () => {
    expect(changeGroups(revisit.changes).map((g) => [g.title, g.items.length])).toEqual([
      ['New', 1],
      ['Vanished', 1],
      ['Changed', 1],
      ['Other', 1],
    ]);
    expect(changeGroups([change({ kind: 'new' })]).map((g) => g.title)).toEqual(['New']);
  });

  it('sums a revisit up for the picker', () => {
    expect(revisitChangeText({ changes: { new: 1, vanished: 2, changed: 0, unexplained: 1 } })).toBe('1 new, 2 vanished · 1 unexplained');
    expect(revisitChangeText({ changes: { new: 0, vanished: 0, changed: 0, unexplained: 0 } })).toBe('no changes');
  });

  it('keeps the panel and the graph at their minimum widths', () => {
    expect(clampSide(100, 1400)).toBe(SIDE_WIDTH.min);
    expect(clampSide(5000, 1400)).toBe(1400 - SIDE_WIDTH.mainMin - 16);
    expect(clampSide(500, 1400)).toBe(500);
    // Too narrow for both: the panel keeps its minimum (the layout stacks there anyway).
    expect(clampSide(500, 500)).toBe(SIDE_WIDTH.min);
  });

  it('remembers the width in this browser, and falls back to the default when storage is empty, odd or blocked', () => {
    const map = new Map<string, string>();
    const store = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    expect(readSideWidth(store)).toBe(SIDE_WIDTH.initial);
    saveSideWidth(512.4, store);
    expect(readSideWidth(store)).toBe(512);
    map.set('roverqa.map.side-width', 'wide');
    expect(readSideWidth(store)).toBe(SIDE_WIDTH.initial);
    const blocked = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(readSideWidth(blocked)).toBe(SIDE_WIDTH.initial);
    expect(() => saveSideWidth(500, blocked)).not.toThrow();
  });
});
