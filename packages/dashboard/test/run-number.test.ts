// A run has one number everywhere: views load the run list with different page sizes (1, 100, 200, 500), and the
// number must not depend on how much of the list a view loaded.
import type { Run } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { runNumber } from '../src/data/derive.js';

// 150 runs, newest first, as control's listRuns answers.
const ALL: Pick<Run, 'id' | 'created_at'>[] = Array.from({ length: 150 }, (_, i) => ({
  id: `run_${String(150 - i).padStart(8, '0')}`,
  created_at: new Date(Date.UTC(2026, 0, 1) + (150 - i) * 3_600_000).toISOString(),
}));
const pageOf = (limit: number) => ALL.slice(0, limit);

describe('run numbers', () => {
  it.each([1, 100, 200, 500])('the newest run is #150 with a page of %i', (limit) => {
    expect(runNumber(ALL[0]!, pageOf(limit), ALL.length)).toBe(150);
  });

  it('an older run keeps its number in every page that holds it', () => {
    const run = ALL[40]!;
    expect(new Set([100, 200, 500].map((l) => runNumber(run, pageOf(l), ALL.length)))).toEqual(new Set([110]));
  });

  it('without a total, numbers count the runs given', () => {
    expect(runNumber(ALL[0]!, pageOf(3), undefined)).toBe(3);
  });
});
