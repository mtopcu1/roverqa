// Repro cause analysis in the dashboard: badges per layer, the Short/Full paths, the repro filters and the Flows lane.
import { describe, expect, it } from 'vitest';
import { countByRepro, matchesRepro, reproBadge, reproPaths } from '../src/data/derive.js';
import { loadBundle } from './load.js';

const b = loadBundle();
const fnd = (id: string) => b.findings.find((x) => x.id === id)!;

describe('repro badges', () => {
  it('one badge per layer, the inferred one with its cause line, the not-analysed one never as unexplained', () => {
    expect(reproBadge(fnd('fnd_tb0001'))).toMatchObject({ state: 'direct', tone: 'accent', label: 'Direct', verified: true });
    expect(reproBadge(fnd('fnd_tb0002'))).toMatchObject({ state: 'recorded', tone: 'info', label: 'Recorded cause' });
    const inferred = reproBadge(fnd('fnd_tb0004'))!;
    expect(inferred).toMatchObject({ state: 'inferred', tone: 'violet', label: 'Inferred cause' });
    expect(inferred.cause).toMatch(/^needed: /);
    expect(reproBadge(fnd('fnd_tb0005'))).toMatchObject({
      state: 'unexplained',
      tone: 'warn',
      label: 'Cause not found: full path shown',
      cause: null,
    });
    expect(reproBadge(fnd('fnd_tb0006'))).toMatchObject({ state: 'not_analysed', tone: 'neutral', label: 'Not analysed yet' });
    // Findings that were never confirmed have no badge.
    expect(reproBadge(fnd('fnd_tb0003'))).toBeNull();
  });

  it('while running it says so, with no layer yet', () => {
    const f = fnd('fnd_tb0001');
    const running = { ...f, repro_analysis: { ...f.repro_analysis!, status: 'running' as const, layer: null } };
    expect(reproBadge(running)).toMatchObject({ state: 'analysing', label: 'Finding the shortest path', verified: false });
  });
});

describe('short and full paths', () => {
  it('a won layer offers the short path first, with the full path behind the toggle', () => {
    const f = fnd('fnd_tb0002');
    const p = reproPaths(f);
    expect(p.initial).toBe('short');
    expect(p.short).toEqual(f.repro_analysis!.short_path);
    expect(p.full).toEqual(f.repro_analysis!.full_path);
    expect(p.short!.length).toBeLessThan(p.full.length);
    expect(p.full.some((s) => s.relevance)).toBe(true);
  });

  it('unexplained and not-analysed findings show the full path only', () => {
    expect(reproPaths(fnd('fnd_tb0005'))).toMatchObject({ short: null, initial: 'full' });
    const old = reproPaths(fnd('fnd_tb0006'));
    expect(old).toMatchObject({ short: null, initial: 'full' });
    expect(old.full).toEqual(fnd('fnd_tb0006').repro_path);
  });
});

describe('repro filters', () => {
  it('counts unexplained and not-analysed findings apart', () => {
    expect(countByRepro(b.findings)).toEqual({ unexplained: 1, not_analysed: 1 });
    expect(b.findings.filter((f) => matchesRepro(f, 'unexplained')).map((f) => f.id)).toEqual(['fnd_tb0005']);
    expect(b.findings.filter((f) => matchesRepro(f, 'not_analysed')).map((f) => f.id)).toEqual(['fnd_tb0006']);
  });
});
