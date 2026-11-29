// The four usage charts (`GET /usage/summary`) computed from raw records, the one implementation control serves and
// the dashboard's fixture data uses, so the demo shows the numbers control would show.
import type { Finding } from './model/findings.js';
import type { AccountLimitSample, UsageRecord, UsageSummary } from './model/usage.js';

const HOUR = 3_600_000;

/** Money and averages keep 6 decimals, so float sums don't show as 0.30000000000000004. */
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Statuses that count as a confirmed finding for tokens per finding (a duplicate was confirmed before it merged). */
const CONFIRMED: ReadonlySet<Finding['status']> = new Set(['confirmed', 'filed', 'duplicate']);

/**
 * The fields the summary sums. A row can also stand for several records of one bucket, source and persona, summed.
 * `health_calls`: how many of them are paid calls control's health checks made (none when left out).
 */
export type UsageSummaryRecord = Pick<
  UsageRecord,
  'at' | 'source' | 'persona_id' | 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cost_usd'
> & { health_calls?: number };

export interface UsageSummaryInput {
  /** Records, steps, samples and findings may cover more than [from, to): only those inside count. */
  records: readonly UsageSummaryRecord[];
  limits: readonly AccountLimitSample[];
  /** `started_at` of each step, or `{ at, n }` for n steps that started in `at`'s bucket. */
  stepsAt: readonly (string | { at: string; n: number })[];
  /** `n`: this many findings with this status, reported in `reported_at`'s bucket (default 1). */
  findings: readonly (Pick<Finding, 'status' | 'reported_at'> & { n?: number })[];
  /** Names for the per-persona chart; an unknown id shows as itself. */
  personas: readonly { id: string; name: string }[];
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  /** 7-day percent at which the fleet pauses: the forecast's target. */
  capPct: number;
}

export function summarizeUsage(input: UsageSummaryInput): UsageSummary {
  const from = Date.parse(input.from);
  const to = Date.parse(input.to);
  const inside = (iso: string) => {
    const t = Date.parse(iso);
    return t >= from && t < to;
  };
  const size = input.bucket === 'hour' ? HOUR : 24 * HOUR;
  const start0 = Math.floor(from / size) * size;
  const buckets: UsageSummary['buckets'] = [];
  for (let t = start0; t < to; t += size)
    buckets.push({
      start: new Date(t).toISOString(),
      brain_input_tokens: 0,
      brain_output_tokens: 0,
      brain_cache_read_tokens: 0,
      vision_input_tokens: 0,
      vision_output_tokens: 0,
      cost_usd: 0,
      steps: 0,
      health_calls: 0,
    });
  const bucketOf = (iso: string) => buckets[Math.floor((Date.parse(iso) - start0) / size)] ?? buckets[0];

  const records = input.records.filter((r) => inside(r.at));
  const perPersona = new Map<string, { brain: number; vision: number; cost: number }>();
  let tokens = 0;
  for (const r of records) {
    const b = bucketOf(r.at);
    if (!b) continue;
    const n = r.input_tokens + r.output_tokens;
    if (r.source === 'brain') {
      b.brain_input_tokens += r.input_tokens;
      b.brain_output_tokens += r.output_tokens;
      b.brain_cache_read_tokens += r.cache_read_tokens;
    } else if (r.source === 'vision') {
      b.vision_input_tokens += r.input_tokens;
      b.vision_output_tokens += r.output_tokens;
    }
    b.cost_usd += r.cost_usd ?? 0;
    b.health_calls += r.health_calls ?? 0;
    if (r.source !== 'embedder') tokens += n;
    if (!r.persona_id) continue;
    const p = perPersona.get(r.persona_id) ?? { brain: 0, vision: 0, cost: 0 };
    if (r.source === 'brain') p.brain += n;
    else if (r.source === 'vision') p.vision += n;
    p.cost += r.cost_usd ?? 0;
    perPersona.set(r.persona_id, p);
  }
  for (const s of input.stepsAt) {
    const [at, n] = typeof s === 'string' ? [s, 1] : [s.at, s.n];
    const b = inside(at) ? bucketOf(at) : undefined;
    if (b) b.steps += n;
  }

  const account = input.limits.filter((l) => inside(l.at)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const names = new Map(input.personas.map((p) => [p.id, p.name]));
  const confirmed = input.findings.reduce((c, f) => c + (CONFIRMED.has(f.status) && inside(f.reported_at) ? (f.n ?? 1) : 0), 0);
  return {
    from: input.from,
    to: input.to,
    bucket: input.bucket,
    buckets: buckets.map((b) => ({ ...b, cost_usd: round6(b.cost_usd) })),
    account,
    forecast: usageForecast(account, input.capPct),
    per_persona: [...perPersona.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([id, e]) => ({
        persona_id: id,
        name: names.get(id) ?? id,
        brain_tokens: e.brain,
        vision_tokens: e.vision,
        cost_usd: round6(e.cost),
      })),
    tokens_per_confirmed_finding: confirmed > 0 ? Math.round(tokens / confirmed) : null,
  };
}

/**
 * Burn rate of the 7-day percent: the least-squares slope over the samples since the last weekly reset (a drop
 * starts a new segment), and when it reaches `capPct` at that rate. Both null with fewer than two samples in the
 * segment; no date when the percent isn't rising.
 */
export function usageForecast(samples: readonly AccountLimitSample[], capPct: number): UsageSummary['forecast'] {
  const pts = samples
    .flatMap((s) => (s.seven_day_pct === null ? [] : [{ t: Date.parse(s.at) / HOUR, y: s.seven_day_pct }]))
    .sort((a, b) => a.t - b.t);
  // Only the samples after the last drop (a weekly reset) are one burn.
  const start = pts.reduce((at, p, i) => (i > 0 && p.y < (pts[i - 1]?.y ?? p.y) ? i : at), 0);
  const seg = pts.slice(start);
  const none = { seven_day_pct_per_hour: null, seven_day_cap_reached_at: null };
  if (seg.length < 2) return none;
  const n = seg.length;
  const mt = seg.reduce((s, p) => s + p.t, 0) / n;
  const my = seg.reduce((s, p) => s + p.y, 0) / n;
  const den = seg.reduce((s, p) => s + (p.t - mt) ** 2, 0);
  const last = seg.at(-1);
  if (den === 0 || !last) return none;
  const slope = seg.reduce((s, p) => s + (p.t - mt) * (p.y - my), 0) / den;
  let reached: string | null = null;
  if (slope > 0) reached = new Date((last.y >= capPct ? last.t : last.t + (capPct - last.y) / slope) * HOUR).toISOString();
  return { seven_day_pct_per_hour: Math.round(slope * 1000) / 1000, seven_day_cap_reached_at: reached };
}
