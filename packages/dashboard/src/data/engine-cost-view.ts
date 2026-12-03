// What the Overview's Engine cost card shows, as plain functions: each line's total and its share per confirmed bug.
import { type EngineCost, LEAD_ORACLES } from '@roverqa/shared';
import { fmtSpan, fmtTokens, fmtUsd } from './format.js';

export interface CostLine {
  /** What it is, and where it runs. */
  label: string;
  where: string;
  /** Per confirmed bug, or why there is no such number. */
  perBug: string;
  total: string;
}

const perBug = (v: number | null, fmt: (n: number) => string) => (v === null ? 'no bug confirmed yet' : `${fmt(v)} per confirmed bug`);
const cpu = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : fmtSpan(ms));

export function costLines(c: EngineCost): CostLine[] {
  return [
    {
      label: 'Vision',
      where: 'through the configured API',
      perBug: perBug(c.api.per_confirmed_usd, fmtUsd),
      total: `${fmtUsd(c.api.cost_usd)} · ${c.api.calls} paid call${c.api.calls === 1 ? '' : 's'}`,
    },
    {
      label: 'Perception',
      where: 'locally on CPU',
      perBug: c.perception ? perBug(c.perception.per_confirmed_ms, cpu) : (c.perception_reason ?? 'not reported'),
      total: c.perception ? `${cpu(c.perception.cpu_ms)} CPU` : '—',
    },
    {
      label: 'Brain',
      where: 'on your Claude plan',
      perBug: perBug(c.brain.per_confirmed_tokens, (n) => `${fmtTokens(n)} tokens`),
      total: `${fmtTokens(c.brain.tokens)} tokens`,
    },
  ];
}

type Oracle = (typeof LEAD_ORACLES)[number];

/** Each oracle's share of the leads, in percent of the busiest oracle (for the bars). */
export function oracleBars(c: EngineCost): { oracle: Oracle; n: number; pct: number }[] {
  const max = Math.max(1, ...LEAD_ORACLES.map((o) => c.leads_by_oracle[o]));
  return LEAD_ORACLES.map((o) => ({ oracle: o, n: c.leads_by_oracle[o], pct: Math.round((c.leads_by_oracle[o] / max) * 100) }));
}
