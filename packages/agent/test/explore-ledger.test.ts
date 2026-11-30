// The per-screen ledgers agree with each other: one key for an element's label, one long-text threshold.
import { ScreenDescription } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { ActionCoverage, actionKindsOf } from '../src/explore/actions.js';
import { ExplorationLedger, LONG_TEXT_CHARS, safeInputClass } from '../src/explore/checklist.js';

const desc = (labels: string[]): ScreenDescription =>
  ScreenDescription.parse({
    app_area: 'Tasks',
    screen_kind: 'form',
    title: null,
    nav_selected: null,
    overlay: null,
    regions: [],
    primary_controls: [],
    anomalies: [],
    scrollable: { vertical: false, horizontal: false },
    more_content: { below: false, right: false },
    elements: labels.map((label) => ({ label, type: label === 'Title' ? 'input' : 'button', region: null, confidence: 'low' })),
    counters: [],
    occlusions: [],
  });

describe('exploration ledger: one key per label', () => {
  it('a confidence raised by the hover check reaches the checklist, whatever the label spacing or case', () => {
    const l = new ExplorationLedger();
    l.setConfidence('s1', 'Save  Draft ', 'high');
    const c = l.checklist({ id: null, name: null, key: 's1' }, desc(['save draft']));
    expect(c.untried_elements).toEqual([{ label: 'save draft', type: 'button', confidence: 'high' }]);
    expect(l.confidenceOf('s1', 'SAVE DRAFT')).toBe('high');
  });

  it('hovered and tried labels are found the same way', () => {
    const l = new ExplorationLedger();
    l.markHovered('s1', 'Save  draft');
    l.markTried('s1', 'Delete ');
    expect(l.wasHovered('s1', 'save draft')).toBe(true);
    expect(l.wasTried('s1', 'delete')).toBe(true);
    expect(l.hoveredCount('s1')).toBe(1);
    expect(l.wasHovered('s2', 'save draft')).toBe(false);
  });
});

describe('long text: one threshold for the checklist, the action coverage and the hint', () => {
  const typed = (text: string) =>
    actionKindsOf('type into Title', [{ kind: 'action', action_type: 'Input', typed_text: text, key_name: null }]);

  it('counts text from the threshold as long in both ledgers, and shorter text in neither', () => {
    const long = 'x'.repeat(LONG_TEXT_CHARS);
    const short = 'x'.repeat(LONG_TEXT_CHARS - 1);
    expect(safeInputClass(long)).toBe('long');
    expect(typed(long).has('long_text')).toBe(true);
    expect(safeInputClass(short)).toBeNull();
    expect(typed(short).has('long_text')).toBe(false);
  });

  it('the hint asks for text of the length that counts', () => {
    const c = new ActionCoverage();
    c.note('s1', ['back', 'escape', 'odd_chars', 'empty_submit', 'double_click', 'resize']);
    expect(c.hint('s1', desc(['Title', 'Save']), 'default')).toContain(`very long text (${LONG_TEXT_CHARS}+ characters)`);
  });
});
