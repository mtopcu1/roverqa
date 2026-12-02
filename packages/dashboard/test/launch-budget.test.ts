// Launch sheet › budget preflight. Failure class: a provider account that is low on, or out of, credits. The sheet must
// say so before Launch is pressed: a warning below the endpoint's minimum, a refusal at or below zero or with a refused
// key, and nothing when the balance is fine or the provider offers no balance at all.
import type { BudgetCheck } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { budgetLines } from '../src/components/launch/Budget.js';

const check = (over: Partial<BudgetCheck>): BudgetCheck => ({
  endpoint_id: 'ep_1',
  endpoint_name: 'Vision',
  status: 'ok',
  balance_usd: 12,
  min_balance_usd: 1,
  detail: 'balance $12.00',
  checked_at: '2026-12-01T00:00:00Z',
  ...over,
});

describe('budget preflight lines', () => {
  it('says nothing when every endpoint is ok or offers no balance', () => {
    expect(budgetLines([check({}), check({ status: 'unknown', balance_usd: null, detail: 'the provider offers no balance' })])).toEqual([]);
  });

  it('warns below the minimum: the run may start but can stop when the credits run out', () => {
    const [line] = budgetLines([check({ status: 'warn', balance_usd: 0.4, detail: 'balance $0.40, below the minimum $1.00' })]);
    expect(line?.tone).toBe('warn');
    expect(line?.text).toContain('below the minimum');
    expect(line?.text).toContain('may stop');
  });

  it('marks an empty balance or a refused key as a refusal, with the balance when known', () => {
    const lines = budgetLines([
      check({ status: 'fail', balance_usd: 0, detail: 'no credits left: top up' }),
      check({ endpoint_name: 'Fallback', status: 'fail', balance_usd: null, detail: 'the provider refused the key' }),
    ]);
    expect(lines.map((l) => l.tone)).toEqual(['danger', 'danger']);
    expect(lines[0]?.text).toContain('($0.00)');
    expect(lines[0]?.text).toContain('refuses the run');
    expect(lines[1]?.text).not.toContain('$');
  });
});
