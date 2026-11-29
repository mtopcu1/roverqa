import { describe, expect, it } from 'vitest';
import type { AccountLimitSample, UsageRecord } from '../src/index.js';
import { summarizeUsage, usageForecast } from '../src/index.js';

const h = (n: number) => new Date(Date.UTC(2026, 10, 20) + n * 3_600_000).toISOString();
const sample = (hour: number, pct: number | null): AccountLimitSample => ({
  id: `als_${hour}`,
  at: h(hour),
  source: 'oauth_usage',
  five_hour_pct: null,
  seven_day_pct: pct,
  five_hour_resets_at: null,
  seven_day_resets_at: null,
});
const rec = (hour: number, over: Partial<UsageRecord>): UsageRecord =>
  ({
    id: `use_${hour}_${over.source ?? 'brain'}_${over.persona_id ?? ''}`,
    project_id: 'prj_a',
    run_id: null,
    job_id: null,
    agent_id: null,
    persona_id: null,
    source: 'brain',
    model: 'm',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cost_usd: null,
    at: h(hour),
    ...over,
  }) as UsageRecord;
const base = {
  records: [],
  limits: [],
  stepsAt: [],
  findings: [],
  personas: [],
  from: h(0),
  to: h(6),
  bucket: 'hour' as const,
  capPct: 80,
};

describe('usageForecast', () => {
  it('measures the burn since the last weekly reset only', () => {
    const f = usageForecast(
      [50, 55, 58, 2, 6, 10].map((pct, i) => sample(i, pct)),
      80,
    );
    expect(f.seven_day_pct_per_hour).toBe(4);
    expect(f.seven_day_cap_reached_at).toBe(h(5 + 70 / 4));
  });
  it('sorts the samples by time first', () => {
    expect(usageForecast([sample(2, 30), sample(0, 10), sample(1, 20)], 80).seven_day_pct_per_hour).toBe(10);
  });
  it('gives a rate but no date while the percent is flat, and nothing with one sample since the reset', () => {
    expect(usageForecast([sample(0, 10), sample(1, 20), sample(2, 5)], 80)).toEqual({
      seven_day_pct_per_hour: null,
      seven_day_cap_reached_at: null,
    });
    expect(usageForecast([sample(0, 10), sample(2, 10), sample(1, 10)], 80)).toEqual({
      seven_day_pct_per_hour: 0,
      seven_day_cap_reached_at: null,
    });
    expect(usageForecast([sample(0, 10), sample(1, null)], 80).seven_day_pct_per_hour).toBeNull();
  });
  it('says now when the cap is already reached', () => {
    expect(usageForecast([sample(0, 70), sample(1, 85)], 80).seven_day_cap_reached_at).toBe(h(1));
  });
});

describe('summarizeUsage', () => {
  it('counts only what lies inside [from, to)', () => {
    const s = summarizeUsage({
      ...base,
      records: [rec(-1, { input_tokens: 999 }), rec(0, { input_tokens: 10, output_tokens: 5 }), rec(6, { input_tokens: 999 })],
      limits: [sample(-2, 90), sample(3, 20), sample(1, 10), sample(7, 99)],
      stepsAt: [h(-1), h(2), h(2.5), h(6)],
      findings: [
        { status: 'confirmed', reported_at: h(-1) },
        { status: 'filed', reported_at: h(1) },
        { status: 'duplicate', reported_at: h(2) },
        { status: 'suspect', reported_at: h(2) },
      ],
    });
    expect(s.buckets).toHaveLength(6);
    expect(s.buckets[0]).toMatchObject({ brain_input_tokens: 10, brain_output_tokens: 5 });
    expect(s.buckets.map((b) => b.steps)).toEqual([0, 0, 2, 0, 0, 0]);
    // Samples inside the window, oldest first; the forecast uses the same ones.
    expect(s.account.map((a) => a.seven_day_pct)).toEqual([10, 20]);
    expect(s.forecast.seven_day_pct_per_hour).toBe(5);
    // A duplicate was confirmed before it merged, so it counts; the one before `from` does not.
    expect(s.tokens_per_confirmed_finding).toBe(8);
  });
  it('lists personas by id with 6-decimal costs, and leaves the embedder out of tokens per finding', () => {
    const s = summarizeUsage({
      ...base,
      records: [
        rec(1, { persona_id: 'per_b', input_tokens: 3, cost_usd: 0.1 }),
        rec(1, { persona_id: 'per_b', source: 'vision', output_tokens: 4, cost_usd: 0.2 }),
        rec(2, { persona_id: 'per_a', input_tokens: 1, cost_usd: 0.0000004 }),
        rec(2, { source: 'embedder', input_tokens: 1000 }),
      ],
      findings: [{ status: 'confirmed', reported_at: h(1) }],
      personas: [{ id: 'per_b', name: 'Ann' }],
    });
    expect(s.per_persona).toEqual([
      { persona_id: 'per_a', name: 'per_a', brain_tokens: 1, vision_tokens: 0, cost_usd: 0 },
      { persona_id: 'per_b', name: 'Ann', brain_tokens: 3, vision_tokens: 4, cost_usd: 0.3 },
    ]);
    expect(s.buckets[1]!.cost_usd).toBe(0.3);
    expect(s.tokens_per_confirmed_finding).toBe(8);
  });
  it('starts day buckets at midnight UTC', () => {
    const s = summarizeUsage({ ...base, from: h(5), to: h(30), bucket: 'day' });
    expect(s.buckets.map((b) => b.start)).toEqual([h(0), h(24)]);
  });
  it('counts paid health-check calls per bucket; their tokens and cost stay in the vision and cost columns', () => {
    const s = summarizeUsage({
      ...base,
      records: [
        { ...rec(1, { source: 'vision', input_tokens: 40, output_tokens: 2, cost_usd: 0.001 }), health_calls: 2 },
        rec(1, { source: 'vision', persona_id: 'per_a', input_tokens: 100, output_tokens: 10 }),
        { ...rec(3, { source: 'vision' }), health_calls: 1 },
      ],
    });
    expect(s.buckets.map((b) => b.health_calls)).toEqual([0, 2, 0, 1, 0, 0]);
    expect(s.buckets[1]).toMatchObject({ vision_input_tokens: 140, vision_output_tokens: 12, cost_usd: 0.001 });
    expect(s.per_persona.map((p) => p.persona_id)).toEqual(['per_a']);
  });
});
