// Fixture Engine cost (getEngineCost): the Overview card's numbers from the fixture bundle, the way control works them
// out: findings first confirmed in the window, API spend and brain tokens from the usage records, leads per layer from
// the fixture inbox. Perception CPU time is a fixed sample, as an engine with the `usage` capability would report it.
import type { EngineCost, Finding, LeadItem, OracleLayer, UsageRecord } from '@roverqa/shared';

const DAY_MS = 24 * 3600_000;
/** CPU milliseconds of perception per fixture day. */
const PERCEPTION_MS_PER_DAY = 14 * 60_000;

export interface EngineCostData {
  findings: readonly Pick<Finding, 'history'>[];
  usage_records: readonly UsageRecord[];
}

export function fixtureEngineCost(data: EngineCostData, leads: readonly LeadItem[], now: number, days: number): EngineCost {
  const from = new Date(now - days * DAY_MS).toISOString();
  const to = new Date(now).toISOString();
  const inWindow = (at: string) => at >= from && at <= to;
  const confirmed = data.findings.filter((f) => {
    const first = f.history.find((e) => e.to === 'confirmed');
    return first && inWindow(first.at);
  }).length;
  const per = (x: number) => (confirmed ? x / confirmed : null);
  const records = data.usage_records.filter((r) => inWindow(r.at));
  const paid = records.filter((r) => r.source !== 'brain' && r.cost_usd !== null);
  const cost = paid.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  const tokens = records.filter((r) => r.source === 'brain').reduce((s, r) => s + r.input_tokens + r.output_tokens, 0);
  const cpu = PERCEPTION_MS_PER_DAY * days;
  const layer = (l: OracleLayer) => leads.filter((it) => it.lead.oracle.layer === l && inWindow(it.lead.raised_at)).length;
  return {
    from,
    to,
    confirmed_bugs: confirmed,
    api: { cost_usd: cost, calls: paid.length, per_confirmed_usd: per(cost) },
    brain: { tokens, per_confirmed_tokens: per(tokens) },
    perception: { cpu_ms: cpu, per_confirmed_ms: per(cpu) },
    perception_reason: null,
    leads_by_layer: { ruleset: layer('ruleset'), app_vs_itself: layer('app_vs_itself'), intuition: layer('intuition') },
  };
}
