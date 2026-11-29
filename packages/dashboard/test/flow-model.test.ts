// Flows view model: merged loop arrows with counts and a cap, finding lanes (short path by default, full journey on
// demand), filter chips with counts and the default (Confirmed + Filed), and the sorted, searchable finding picker.
import { type Finding, findingPaths, findingSummary } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  capLoops,
  chipCounts,
  DEFAULT_STATUS,
  filterByChips,
  findingLane,
  layerChipOf,
  loopText,
  mergeLoops,
  parseChips,
  reposOf,
  searchFindings,
  serializeChips,
  sortForPicker,
  statusChipOf,
  toggle,
} from '../src/components/map/flow-model.js';
import { laneSteps } from '../src/data/derive.js';
import { loadBundle } from './load.js';

const b = loadBundle();
const known = new Set(b.screens.map((s) => s.id));
const nameOf = (id: string) => b.screens.find((s) => s.id === id)?.name ?? id;
const byId = (id: string) => b.findings.find((f) => f.id === id)!;

describe('loop arrows', () => {
  // A journey that keeps coming back to the board: B T B S B D B T.
  const seq = ['B', 'T', 'B', 'S', 'B', 'D', 'B', 'T'].map((screen_id, i) => ({ screen_id, step_id: `s${i}` }));
  const { loops } = laneSteps(seq, (id) => id);

  it('repeated returns to the same screen become one arrow with a count', () => {
    expect(loops).toHaveLength(4);
    const merged = mergeLoops(loops);
    expect(merged.map((l) => [l.to, l.count])).toEqual([
      [0, 3],
      [1, 1],
    ]);
    // Drawn from the last return.
    expect(merged[0]!.from).toBe(6);
    expect(loopText(merged[0]!)).toBe('↺×3 loop to start');
    expect(loopText(merged[1]!)).toBe('↺ back to T · step 2');
  });

  it('past the cap, the most frequent arrows are drawn; the rest are extra (shown on hover)', () => {
    const many = mergeLoops([
      { from: 5, to: 0, label: 'a' },
      { from: 6, to: 1, label: 'b' },
      { from: 7, to: 2, label: 'c' },
      { from: 8, to: 2, label: 'c' },
      { from: 9, to: 3, label: 'd' },
    ]);
    const { shown, extra } = capLoops(many, 2);
    expect(extra).toBe(2);
    expect([...shown].map((l) => l.to)).toContain(2);
    expect(capLoops(many, 10).extra).toBe(0);
  });
});

/** A lane as the Flows view builds it: the list's summary plus the finding's paths (listFindingPaths). */
const laneOf = (f: Finding) => findingLane(findingSummary(f), findingPaths(f), known, nameOf);

describe('finding lanes', () => {
  it('a lane whose paths have not loaded yet shows no steps', () => {
    const lane = findingLane(findingSummary(byId('fnd_tb0002')), undefined, known, nameOf);
    expect(lane.main.steps).toEqual([]);
    expect(lane.full).toBeNull();
  });

  it('a recorded-cause finding shows its direct path, the full path collapsed behind it', () => {
    const lane = laneOf(byId('fnd_tb0002'));
    expect(lane.mainKind).toBe('direct');
    expect(lane.mainSteps).toBe(byId('fnd_tb0002').repro_analysis!.short_path.length);
    expect(lane.full).not.toBeNull();
    expect(lane.fullSteps).toBe(byId('fnd_tb0002').repro_analysis!.full_path.length);
    expect(lane.full!.steps.length).toBeGreaterThanOrEqual(lane.main.steps.length);
  });

  it('the direct path keeps the step that caused the symptom', () => {
    const lane = laneOf(byId('fnd_tb0002'));
    expect(lane.main.steps.map((s) => s.screen_id)).toEqual(['scr_board', 'scr_tasks', 'scr_taskdelete', 'scr_tasks', 'scr_tasksempty']);
  });

  it('an unexplained finding has no direct path: cause not found, the full path behind it', () => {
    const lane = laneOf(byId('fnd_tb0005'));
    expect(lane.mainKind).toBe('unexplained');
    expect(lane.main.steps).toEqual([]);
    expect(lane.full).not.toBeNull();
  });

  it('a finding with no path yet keeps an empty lane (the view shows its status line)', () => {
    const lane = laneOf(byId('fnd_tb0003'));
    expect(lane.mainKind).toBe('pending');
    expect(lane.main.steps).toEqual([]);
    expect(lane.full).toBeNull();
  });

  it('a finding without an analysis has no direct path yet; its repro path is the full path', () => {
    const lane = laneOf(byId('fnd_tb0006'));
    expect(lane.mainKind).toBe('pending');
    expect(lane.fullSteps).toBe(byId('fnd_tb0006').repro_path.length);
  });

  it('every lane merges its loops: never two arrows to the same step', () => {
    for (const f of b.findings) {
      const lane = laneOf(f);
      for (const t of [lane.main, lane.full]) {
        if (!t) continue;
        const targets = t.loops.map((l) => l.to);
        expect(new Set(targets).size).toBe(targets.length);
      }
    }
  });
});

describe('filter chips', () => {
  it('statuses and layers map to one chip each', () => {
    expect(statusChipOf('confirmed')).toBe('confirmed');
    expect(statusChipOf('finished')).toBe('filed');
    expect(statusChipOf('repro_running')).toBe('repro');
    expect(statusChipOf('flaky')).toBe('not_reproduced');
    expect(statusChipOf('duplicate')).toBe('rejected');
    expect(layerChipOf(byId('fnd_tb0004'))).toBe('inferred');
    expect(layerChipOf(byId('fnd_tb0006'))).toBe('not_analysed');
    // Never confirmed: no analysis is due, so it counts as not analysed too.
    expect(layerChipOf(byId('fnd_tb0003'))).toBe('not_analysed');
  });

  it('the default is Confirmed + Filed; an empty selection is "any"', () => {
    expect(parseChips(null, DEFAULT_STATUS)).toEqual(['confirmed', 'filed']);
    expect(parseChips('any', DEFAULT_STATUS)).toEqual([]);
    expect(parseChips('rejected,repro')).toEqual(['rejected', 'repro']);
    expect(serializeChips(['filed', 'confirmed'], DEFAULT_STATUS)).toBeNull();
    expect(serializeChips([], DEFAULT_STATUS)).toBe('any');
    expect(serializeChips(['repro'], DEFAULT_STATUS)).toBe('repro');
    expect(toggle(['a', 'b'], 'a')).toEqual(['b']);
    expect(toggle(['a'], 'b')).toEqual(['a', 'b']);
  });

  it('chips are OR within a dimension and AND across; counts are faceted', () => {
    const sel = { status: ['confirmed', 'filed'], layer: [] as string[], repo: [] as string[] };
    const shown = filterByChips(b.findings, sel);
    expect(shown.every((f) => ['confirmed', 'filed', 'finished'].includes(f.status))).toBe(true);
    expect(shown.map((f) => f.id)).not.toContain('fnd_tb0003');
    const counts = chipCounts(b.findings, sel);
    expect(counts.status.confirmed! + counts.status.filed!).toBe(shown.length);
    const layerTotal = Object.values(counts.layer).reduce((a, n) => a + n, 0);
    expect(layerTotal).toBe(shown.length);
    const unexplained = filterByChips(b.findings, { ...sel, layer: ['unexplained'] });
    expect(unexplained.map((f) => f.id)).toEqual(['fnd_tb0005']);
    // Status counts ignore the status selection (so they say what a click would add).
    expect(chipCounts(b.findings, { ...sel, status: ['rejected'] }).status.confirmed).toBe(counts.status.confirmed);
  });

  it('repo chips come from the filed issues', () => {
    const repos = reposOf(b.findings);
    expect(repos).toContain('no issue');
    const f = (repo: string | null) => ({ issue: repo ? { repo } : null }) as unknown as Finding;
    expect(reposOf([f('a/x'), f('a/x')])).toEqual(['a/x']);
    expect(reposOf([f('a/x'), f('b/y'), f(null)])).toEqual(['a/x', 'b/y', 'no issue']);
  });
});

describe('finding picker', () => {
  const fs = [
    { id: 'f1', title: 'Zebra crash', status: 'confirmed' },
    { id: 'f2', title: 'Apple glitch', status: 'rejected' },
    { id: 'f3', title: 'Banana bug', status: 'filed' },
    { id: 'f4', title: 'Cherry issue', status: 'suspect' },
    { id: 'f5', title: 'Apple crash', status: 'repro_running' },
  ] as const satisfies readonly Pick<Finding, 'id' | 'title' | 'status'>[];

  it('sorts confirmed and filed first, then by status group, alphabetical inside', () => {
    expect(sortForPicker(fs).map((f) => f.id)).toEqual(['f3', 'f1', 'f5', 'f4', 'f2']);
  });

  it('filters by every typed word, in the title or the id', () => {
    expect(searchFindings(fs, 'apple').map((f) => f.id)).toEqual(['f2', 'f5']);
    expect(searchFindings(fs, 'CRASH apple').map((f) => f.id)).toEqual(['f5']);
    expect(searchFindings(fs, 'f4').map((f) => f.id)).toEqual(['f4']);
    expect(searchFindings(fs, '  ')).toHaveLength(5);
  });
});
