// The engine's verification report on the finding detail: the verdicts and what they mean, the cause, the strategies
// in order (used, tried, skipped, running), the attempts, the broken-step ladder, the frames and the pending line.
import { FindingVerification, VERIFY_VERDICTS, type VerifyReport } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { fixtureVerification } from '../src/data/fixture-verification.js';
import {
  attemptRows,
  brokenStepLadder,
  causeOf,
  pendingLine,
  reasonWords,
  roundLine,
  strategyRows,
  triggerFrames,
  VERDICTS,
  verdictText,
} from '../src/data/verification-report.js';
import { loadBundle } from './load.js';

const findings = loadBundle().findings;
const verification = (id: string) => {
  const f = findings.find((x) => x.id === id);
  if (!f) throw new Error(`no fixture finding ${id}`);
  return fixtureVerification(f);
};
const reportOf = (id: string): VerifyReport => {
  const r = verification(id).report;
  if (!r) throw new Error(`${id} has no report`);
  return r;
};

describe('verdicts', () => {
  it('explains every verdict of the contract, once', () => {
    expect(VERDICTS.map((v) => v.verdict).sort()).toEqual([...VERIFY_VERDICTS].sort());
    for (const v of VERDICTS) expect(v.meaning).toMatch(/\.$/);
  });

  it('reads a verdict as its label and tone', () => {
    expect(verdictText('reproduced')).toMatchObject({ label: 'Reproduced', tone: 'accent' });
    expect(verdictText('flaky')).toMatchObject({ label: 'Flaky', tone: 'warn' });
  });

  it('says each reason code in plain words, an unknown one as an error', () => {
    expect(reasonWords('host_busy')).toBe('The host was too busy to measure');
    expect(reasonWords('something_new')).toBe(reasonWords('error'));
  });
});

describe('fixture verifications', () => {
  it('validate against the contract, one per sample finding', () => {
    for (const f of findings) expect(() => FindingVerification.parse(fixtureVerification(f))).not.toThrow();
    expect(verification('fnd_tb0002').state).toBe('done');
    expect(verification('fnd_tb0003').state).toBe('running');
  });
});

describe('cause', () => {
  it('leads with the plain reason and the trigger, the raw line and code for Details', () => {
    const v = verification('fnd_tb0002');
    const c = causeOf(reportOf('fnd_tb0002'), v.strategies);
    expect(c.summary).toBe('3 of 3 attempts on a fresh app showed "No tasks match" with the label filter on');
    expect(c.trigger).toBe('filter the task list by label "urgent"');
    expect(c.hypothesis).toBeNull();
    expect(c.raw).toContain('reason code: confirmed');
  });

  it('names the hypothesis the winning path assumed', () => {
    const v = verification('fnd_tb0001');
    expect(causeOf(reportOf('fnd_tb0001'), v.strategies).hypothesis).toBe('the counter ignores deletes while a search is active');
  });
});

describe('strategyRows', () => {
  it('marks the winner used, the rounds before it tried and the rest skipped, in the plan order', () => {
    const rows = strategyRows(verification('fnd_tb0002'));
    expect(rows.map((r) => [r.name, r.state])).toEqual([
      ['Shortened path from what Rover learned', 'tried'],
      ['Shortest visible path', 'used'],
      ['Path from a cause hypothesis', 'skipped'],
      ['Full recorded path', 'skipped'],
    ]);
    expect(rows[0]?.result).toBe('0/3 reproduced · could not decide');
    expect(rows[0]?.note).toBe('path broke at step 2 (the label filter menu was not found)');
    expect(rows[1]?.result).toBe('3/3 reproduced · reproduced');
    expect(rows[2]?.result).toBeNull();
  });

  it('while verifying, the first strategy without a round runs and the others wait', () => {
    expect(strategyRows(verification('fnd_tb0003')).map((r) => r.state)).toEqual(['running', 'next', 'next', 'next']);
  });

  it('a flaky round is used, as the only one that showed the bug', () => {
    const rows = strategyRows(verification('fnd_tb0004'));
    expect(rows[0]).toMatchObject({ state: 'used', result: '1/3 reproduced · reproduced sometimes' });
  });

  it('a stopped verification skips what never ran', () => {
    const v = { ...verification('fnd_tb0003'), state: 'stopped' as const };
    expect(strategyRows(v).every((r) => r.state === 'skipped')).toBe(true);
  });
});

describe('attemptRows', () => {
  it('one row per fresh app copy: how it was made fresh, steps reached, result and host load', () => {
    expect(attemptRows(reportOf('fnd_tb0002'))[0]).toMatchObject({
      copy: 'Fresh app copy 1',
      fresh: 'warm copy',
      reached: '3 steps · trigger reached',
      result: 'Reproduced',
      tone: 'accent',
      reason: null,
      load: '0.31',
      busy: false,
    });
  });

  it('says why an attempt did not reproduce, and flags a busy host', () => {
    const rows = attemptRows(reportOf('fnd_tb0004'));
    expect(rows[0]).toMatchObject({ result: 'Not reproduced', reason: 'the app showed the expected result' });
    expect(rows[2]).toMatchObject({ result: 'Could not decide', busy: true, load: '1.40', reached: '38 steps · trigger not reached' });
  });

  it('leaves out the step count when the engine did not send it', () => {
    const r = reportOf('fnd_tb0002');
    const [a] = attemptRows({ ...r, attempts: r.attempts.map((x) => ({ ...x, steps_reached: null, reached_trigger: false })) });
    expect(a?.reached).toBe('trigger not reached');
  });
});

describe('brokenStepLadder', () => {
  it('names the broken step and the strategy that got past it', () => {
    const l = brokenStepLadder(reportOf('fnd_tb0002'));
    expect(l).toMatchObject({
      broke: 'Step 2 broke on the shortened path from what Rover learned: path broke at step 2 (the label filter menu was not found)',
      recovered: true,
      outcome: 'Got past it: the shortest visible path reproduced the bug.',
    });
    expect(l?.rungs.map((r) => [r.name, r.outcome])).toEqual([
      ['Shortened path from what Rover learned', 'could not decide'],
      ['Shortest visible path', 'reproduced'],
    ]);
  });

  it('is absent when no step broke', () => {
    expect(brokenStepLadder(reportOf('fnd_tb0001'))).toBeNull();
  });

  it('from a broken attempt, says when nothing got past it', () => {
    const r = reportOf('fnd_tb0004');
    const broken = {
      ...r,
      verdict: 'inconclusive' as const,
      winning_strategy: null,
      attempts: r.attempts.map((a, i) =>
        i === 0 ? { ...a, outcome: 'inconclusive' as const, reason_code: 'path_broken' as const, reason: 'step 4: no "Save" button' } : a,
      ),
    };
    expect(brokenStepLadder(broken)).toMatchObject({ recovered: false, outcome: 'No strategy got past the broken step.' });
    expect(brokenStepLadder(broken)?.broke).toMatch(/^Step 4 broke on the shortened path/);
  });
});

describe('frames and lines', () => {
  it("shows a reproduced attempt's before and after frames", () => {
    const f = triggerFrames(reportOf('fnd_tb0002'));
    expect(f?.before?.sha256).toMatch(/^57fb337b/);
    expect(f?.after).not.toBeNull();
  });

  it('sums up the deciding round', () => {
    expect(roundLine(reportOf('fnd_tb0002'))).toBe('3 of 3 attempts reproduced on a fresh app · 2 needed');
    expect(roundLine(reportOf('fnd_tb0004'))).toBe('1 of 3 attempts reproduced on a fresh app · 2 needed');
  });

  it('says where a verification without a report stands', () => {
    const base = { strategies: verification('fnd_tb0003').strategies, error: null };
    expect(pendingLine({ ...base, state: 'running' })).toBe('Verifying on a fresh app · 4 strategies planned');
    expect(pendingLine({ ...base, state: 'planning' })).toMatch(/planning/);
    expect(pendingLine({ ...base, state: 'failed', error: 'app did not start' })).toBe(
      'The verification could not finish: app did not start',
    );
    expect(pendingLine({ ...base, state: 'none' })).toBeNull();
    expect(pendingLine({ ...base, state: 'done' })).toBeNull();
  });
});
