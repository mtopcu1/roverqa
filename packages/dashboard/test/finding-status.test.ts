// Every finding status gets its actions from the contract's transitions, and the same status reads the same on the
// Findings page and on the Map: a new status can't fall into a default group or lose its buttons.
import { canTransition, FINDING_STATUSES } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { statusChipOf } from '../src/components/map/flow-model.js';
import { FINDING_GROUPS, findingActions, findingGroup } from '../src/data/derive.js';

describe('finding actions follow the contract', () => {
  it.each(FINDING_STATUSES)('%s', (s) => {
    const a = findingActions(s);
    expect(a.retry).toBe(canTransition(s, 'repro_queued') && s !== 'repro_running' && s !== 'duplicate');
    expect(a.reject).toBe(canTransition(s, 'rejected'));
    expect(a.file).toBe(canTransition(s, 'filed'));
    expect(a.unmerge).toBe(s === 'duplicate');
    if (a.knownLimit) expect(canTransition(s, 'known_limit')).toBe(true);
  });
});

describe('Findings groups and Map chips agree', () => {
  it('every status is in exactly one Findings group', () => {
    for (const s of FINDING_STATUSES) {
      const groups = FINDING_GROUPS.filter((g) => g.statuses && (g.statuses as readonly string[]).includes(s));
      expect(
        groups.map((g) => g.key),
        s,
      ).toEqual([findingGroup(s)]);
    }
  });

  // Findings group → the Map chips it may show as. The Map has fewer chips, so a group can span two.
  const CHIPS_FOR_GROUP: Record<string, string[]> = {
    confirmed: ['confirmed'],
    filed: ['filed'],
    repro: ['repro'],
    suspect: ['repro', 'not_reproduced'],
    merged: ['rejected'],
    dismissed: ['not_reproduced', 'rejected'],
  };
  it.each(FINDING_STATUSES)('%s', (s) => {
    expect(CHIPS_FOR_GROUP[findingGroup(s)]).toContain(statusChipOf(s));
  });

  it('an inconclusive finding can be retried and is not shown as rejected', () => {
    expect(findingActions('inconclusive')).toMatchObject({ retry: true, reject: true });
    expect(statusChipOf('inconclusive')).toBe('not_reproduced');
  });
});
