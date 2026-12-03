// The verification of a finding on the finding detail: one row per check with the verdict as sent and what it means
// (the reason in plain words when it could not check), where a check without a verdict is and why it waits, the
// strategies in the order they came, and the attempts with what each showed.
import { FindingVerification } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { fixtureVerification } from '../src/data/fixture-verification.js';
import { type CheckRow, checkRows } from '../src/data/verification-report.js';
import { loadBundle } from './load.js';

const findings = loadBundle().findings;
const verification = (id: string) => {
  const f = findings.find((x) => x.id === id);
  if (!f) throw new Error(`no fixture finding ${id}`);
  return fixtureVerification(f);
};
const first = (rows: CheckRow[]): CheckRow => {
  const [row] = rows;
  if (!row) throw new Error('no check');
  return row;
};

const T = '2026-12-01T10:00:00.000Z';
/** A verification with one check, as control would send it. */
const one = (check: Record<string, unknown>) =>
  FindingVerification.parse({
    finding_id: 'fnd_t0000001',
    read_only: false,
    checks: [
      { lead_id: 'lead:1', state: 'judged', waiting: null, strategies: [], verdict: null, requested_at: T, updated_at: T, ...check },
    ],
  });
const verdict = (v: Record<string, unknown>, judgements: Record<string, unknown>[]) => ({
  lead_id: 'lead:1',
  verdict: v,
  attempts: judgements.map((judgement, i) => ({ attempt_id: `att_T${i}AAA`, strategy: 'full_path', judgement })),
});
const violated = {
  result: 'violated',
  measurement: { type: 'effect', input_id: 'inp_T0001', text: 'the label is cut off' },
  confidence: 0.86,
  reason_code: 'label_cut',
};

describe('fixture verifications', () => {
  it('validate against the contract, one per sample finding', () => {
    for (const f of findings) expect(() => FindingVerification.parse(fixtureVerification(f))).not.toThrow();
    expect(verification('fnd_tb0002').checks.map((c) => c.state)).toEqual(['judged']);
    expect(verification('fnd_tb0003').checks.map((c) => c.state)).toEqual(['running']);
    expect(verification('fnd_tb0006').read_only).toBe(true);
  });

  it('a finding with no checked lead has no rows', () => {
    expect(verification('fnd_tb0005').checks).toEqual([]);
    expect(checkRows(verification('fnd_tb0005'))).toEqual([]);
  });
});

describe('verdicts', () => {
  it('each verdict has its label, tone and one line of meaning', () => {
    const said = (type: string, judgement: Record<string, unknown>) => {
      const row = first(checkRows(one({ verdict: verdict({ type }, [judgement]) })));
      return [row.verdict, row.label, row.tone, row.line];
    };
    expect(said('reproduced', violated)).toEqual(['reproduced', 'Reproduced', 'accent', 'The check showed the problem again.']);
    expect(said('flaky', violated)).toEqual(['flaky', 'Flaky', 'warn', 'Some attempts showed the problem and others did not.']);
    expect(said('not_reproduced', { result: 'clear', confidence: 0.9 })).toEqual([
      'not_reproduced',
      'Not reproduced',
      'neutral',
      'The check did not show the problem again.',
    ]);
  });

  it('could not check says the reason in plain words, with the first cause', () => {
    const reason = { known: false, reason: 'diverged', detail: 'the list was empty', cause: { known: false, reason: 'app_unhealthy' } };
    const row = first(checkRows(one({ verdict: verdict({ type: 'could_not_check', reason }, []) })));
    expect(row).toMatchObject({ verdict: 'could_not_check', label: 'Could not check', tone: 'violet' });
    expect(row.line).toBe(
      'The check could not say whether the problem is there: the replay did not reach the place where it was seen (the list was empty), because the app was not healthy.',
    );
    const infra = first(checkRows(verification('fnd_tb0004')));
    expect(infra.line).toBe('The check could not say whether the problem is there: the vision service is out of budget.');
  });

  it('the checks stay in the order sent, oldest first', () => {
    expect(checkRows(verification('fnd_tb0004')).map((c) => c.verdict)).toEqual(['could_not_check', 'flaky']);
  });
});

describe('a check without a verdict', () => {
  it.each([
    ['requested', 'Requested', 'Asked of the checker. No plan is being replayed yet.'],
    ['running', 'Running', 'A plan is being replayed.'],
    ['stopped', 'Stopped', 'Ended without a verdict: the lead was held back, dismissed or closed meanwhile.'],
  ])('%s says where it is', (state, label, line) => {
    const row = first(checkRows(one({ state })));
    expect(row).toMatchObject({ state, verdict: null, label, line, waiting: null, attempts: [] });
  });

  it('a check that waits says why, in plain words', () => {
    const waiting = { known: false, reason: 'infra', infra: { service: 'engine', kind: 'timeout' } };
    expect(first(checkRows(one({ state: 'requested', waiting }))).waiting).toBe(
      'Waiting for the checker: the engine service did not answer in time',
    );
  });

  it('the fixture finding still being checked has its strategy and no attempts', () => {
    expect(first(checkRows(verification('fnd_tb0003')))).toMatchObject({
      state: 'running',
      strategies: [{ n: 1, name: 'Shortened path from what Rover learned' }],
      attempts: [],
    });
  });
});

describe('strategies and attempts', () => {
  it('strategies keep the order they came in; a name without words here is shown in its own words', () => {
    expect(first(checkRows(verification('fnd_tb0001'))).strategies.map((s) => s.name)).toEqual([
      'Shortened path from what Rover learned',
      'Shortest visible path',
      'Path from a cause hypothesis',
    ]);
    expect(first(checkRows(one({ state: 'running', strategies: ['full_path', 'state_reset_path', 'full_path'] }))).strategies).toEqual([
      { n: 1, name: 'Full recorded path' },
      { n: 2, name: 'State reset path' },
      { n: 3, name: 'Full recorded path' },
    ]);
  });

  it('one row per attempt: strategy, judgement, reason and confidence', () => {
    const rows = first(checkRows(verification('fnd_tb0002'))).attempts;
    expect(rows.map((a) => `${a.strategy} · ${a.judgement} · ${a.confidence}`)).toEqual([
      'Shortened path from what Rover learned · Unknown · null',
      'Shortest visible path · Violated · 86%',
      'Shortest visible path · Violated · 86%',
      'Shortest visible path · Violated · 86%',
    ]);
    expect(rows[0]?.reason).toBe('the replay did not reach the place where it was seen (the label filter menu was not found)');
    expect(new Set(rows.map((a) => a.key)).size).toBe(rows.length);
  });

  it('a violated attempt says its reason as sent with what was seen; a clear one has no reason', () => {
    const rows = first(
      checkRows(
        one({
          verdict: verdict({ type: 'flaky' }, [
            violated,
            { ...violated, measurement: { type: 'measurement', measurement_id: 'mes_T0001' } },
            { result: 'clear', confidence: 0.914 },
          ]),
        }),
      ),
    ).attempts;
    expect(rows.map((a) => [a.judgement, a.tone, a.reason, a.confidence])).toEqual([
      ['Violated', 'accent', 'label cut: the label is cut off', '86%'],
      ['Violated', 'accent', 'label cut', '86%'],
      ['Clear', 'neutral', null, '91%'],
    ]);
  });
});
