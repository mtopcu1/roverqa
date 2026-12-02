// What the Overview's Engine cost card shows, as plain functions: each line's total and its share per confirmed bug.
import type { EngineCost, OracleLayer } from '@roverqa/shared';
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

const LAYERS: readonly OracleLayer[] = ['ruleset', 'app_vs_itself', 'intuition'];

/** Each layer's share of the leads, in percent of the busiest layer (for the bars). */
export function layerBars(c: EngineCost): { layer: OracleLayer; n: number; pct: number }[] {
  const max = Math.max(1, ...LAYERS.map((l) => c.leads_by_layer[l]));
  return LAYERS.map((l) => ({ layer: l, n: c.leads_by_layer[l], pct: Math.round((c.leads_by_layer[l] / max) * 100) }));
}
