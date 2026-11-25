// Repro cause analysis in the dashboard: state, badges, marks, folds, default view, filters, the extra fixture states.
import { FindingStatus } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import {
  canAnalyze,
  countUnexplained,
  defaultPathView,
  filterFindings,
  foldRuns,
  hasShortPath,
  hypothesisResult,
  reproBadge,
  reproState,
  stepMark,
  stepRef,
  winningHypothesis,
} from '../src/components/repro/model.js';
import { findingGroup } from '../src/data/derive.js';
import { createFixtureApi } from '../src/data/fixtures.js';
import { REPRO_STATE_IDS, reproStateFindings, withReproStates } from '../src/data/repro-fixtures.js';
import { loadBundle } from './load.js';

const b = withReproStates(loadBundle());
const byId = (id: string) => b.findings.find((f) => f.id === id)!;
const [direct, recorded, suspect, inferred, unexplained] = ['fnd_tb0001', 'fnd_tb0002', 'fnd_tb0003', 'fnd_tb0004', 'fnd_tb0005'].map(byId);
const notAnalyzed = byId(REPRO_STATE_IDS.notAnalyzed);
const running = byId(REPRO_STATE_IDS.running);
const flaky = byId(REPRO_STATE_IDS.flaky);
const failed = byId(REPRO_STATE_IDS.error);

describe('repro state and badge', () => {
  it('covers every state in the fixtures', () => {
    expect(reproState(suspect!).kind).toBe('none');
    expect(reproState(notAnalyzed).kind).toBe('not_analyzed');
    expect(reproState(running).kind).toBe('pending');
    expect(reproState(failed).kind).toBe('error');
    for (const f of [direct, recorded, inferred, unexplained, flaky]) expect(reproState(f!).kind).toBe('done');
  });

  it('calm for direct and recorded, violet with the hypothesis for inferred, strongest for unexplained', () => {
    expect(reproBadge(direct!)).toMatchObject({ label: 'Direct', tone: 'neutral', strong: false, line: null });
    expect(reproBadge(recorded!)).toMatchObject({ label: 'Recorded cause', tone: 'neutral', strong: false });
    expect(reproBadge(inferred!)).toMatchObject({ label: 'Inferred cause', tone: 'violet', line: 'needed: 60 s wait before the click' });
    expect(reproBadge(unexplained!)).toMatchObject({ label: 'Cause not found: full path shown', tone: 'warn', strong: true });
    expect(reproBadge(flaky)).toMatchObject({ label: 'Recorded cause · flaky' });
    expect(reproBadge(notAnalyzed)?.label).toBe('Not analyzed yet');
    expect(reproBadge(running)?.label).toBe('Analyzing: trying recorded causes');
    expect(reproBadge(failed)).toMatchObject({ label: 'Analysis failed', tone: 'danger' });
    expect(reproBadge(suspect!)).toBeNull();
  });

  it('offers Analyze on confirmed or filed findings that are not running', () => {
    expect(canAnalyze(notAnalyzed)).toBe(true);
    expect(canAnalyze(failed)).toBe(true);
    expect(canAnalyze(inferred!)).toBe(true);
    expect(canAnalyze(running)).toBe(false);
    expect(canAnalyze(suspect!)).toBe(false);
    expect(canAnalyze({ status: 'finished', repro_analysis: null })).toBe(false);
  });
});

describe('paths', () => {
  it('defaults to the short path only when verified', () => {
    expect(defaultPathView(direct!.repro_analysis)).toBe('short');
    expect(defaultPathView(inferred!.repro_analysis)).toBe('short');
    expect(defaultPathView(flaky.repro_analysis)).toBe('full');
    expect(defaultPathView(unexplained!.repro_analysis)).toBe('full');
    expect(hasShortPath(unexplained!.repro_analysis)).toBe(false);
    expect(hasShortPath(running.repro_analysis)).toBe(false);
  });

  it('marks cause, setup and trigger steps; the rest are not needed', () => {
    const a = recorded!.repro_analysis!;
    const marks = a.full_path.map(stepMark);
    expect(marks.filter((m) => m.relevant).map((m) => m.role)).toEqual(['cause', 'cause', 'trigger']);
    expect(marks.filter((m) => m.relevant).every((m) => m.relevance === 'verified')).toBe(true);
    expect(marks.find((m) => m.role === 'cause')?.reason).toMatch(/urgent/);
    const setup = inferred!.repro_analysis!.short_path.map(stepMark).find((m) => m.role === 'setup');
    expect(setup).toMatchObject({ relevant: true, relevance: 'verified' });
    expect(flaky.repro_analysis!.full_path.map(stepMark).filter((m) => m.relevance === 'likely')).toHaveLength(3);
  });

  it('folds runs of two or more not-needed steps', () => {
    const r = (s: string) => [...s].map((c) => ({ relevant: c === 'x' }));
    expect(foldRuns(r('..x...x.x'))).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 5 },
    ]);
    expect(foldRuns(r('x.x'))).toEqual([]);
    expect(foldRuns(r('x..'))).toEqual([{ start: 1, end: 2 }]);
    expect(foldRuns(r('...'))).toEqual([{ start: 0, end: 2 }]);
  });
});

describe('hypothesis log', () => {
  it('names results, the winner and referenced steps', () => {
    const a = recorded!.repro_analysis!;
    expect(a.hypotheses.map(hypothesisResult)).toEqual(['Not reproduced 0/3', 'Reproduced 3/3', 'Skipped']);
    expect(winningHypothesis(a)?.layer).toBe('recorded');
    expect(stepRef(a, a.hypotheses[1]!.causes[0]!.step_id)).toMatch(/^step \d+ · /);
    expect(stepRef(a, null)).toBe('right before the trigger');
    expect(winningHypothesis(unexplained!.repro_analysis!)).toBeNull();
  });
});

describe('findings filter', () => {
  it('has its own Unexplained filter and count', () => {
    expect(countUnexplained(b.findings)).toBe(1);
    expect(filterFindings(b.findings, 'unexplained', findingGroup).map((f) => f.id)).toEqual(['fnd_tb0005']);
    expect(filterFindings(b.findings, 'all', findingGroup)).toHaveLength(b.findings.length);
    expect(filterFindings(b.findings, 'filed', findingGroup).map((f) => f.id)).toEqual(['fnd_tb0001', 'fnd_tb0004']);
  });
});

describe('fixture states', () => {
  it('adds four valid findings derived from the shared ones', () => {
    const extra = reproStateFindings(loadBundle().findings);
    expect(extra.map((f) => f.id)).toEqual(Object.values(REPRO_STATE_IDS));
    for (const f of extra) {
      expect(FindingStatus.parse(f.status)).toBe('confirmed');
      expect(f.issue).toBeNull();
    }
    expect(new Set(b.findings.map((f) => f.id)).size).toBe(b.findings.length);
  });

  it('analyze_repro queues a fresh analysis in fixture mode', async () => {
    const api = createFixtureApi(b, { clock: () => 0, tickMs: 1e9 });
    const f = await api.call('findingAction', {
      params: { finding_id: REPRO_STATE_IDS.notAnalyzed },
      body: { action: 'analyze_repro', note: null },
    });
    expect(f.repro_analysis).toMatchObject({ status: 'queued', stage: 'direct', hypotheses: [] });
    expect(reproBadge(f)?.label).toBe('Analyzing: trying Direct');
    await expect(
      api.call('findingAction', { params: { finding_id: 'fnd_tb0003' }, body: { action: 'analyze_repro', note: null } }),
    ).rejects.toMatchObject({ status: 409 });
  });
});
