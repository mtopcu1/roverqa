// Usage ingest (UsageRecord, AccountLimitSample) and the four-chart summary (spec §11). Caps: caps.ts.
import type { AccountLimitSample, ApiResponse, UsageRecord } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { SettingsStore } from '../settings.js';
import type { RawStore } from '../store/raw.js';
import { all, type RowOf, upsert } from '../store/rows.js';

type Summary = ApiResponse<'getUsageSummary'>;

const HOUR = 3600_000;

export class Usage {
  /** Called after new records or limit samples are stored (usage caps re-evaluate). */
  onChange: ((what: 'records' | 'limits') => void) | null = null;

  constructor(
    private db: Db,
    private store: RawStore,
    private bus: EventBus,
    private settings: SettingsStore,
  ) {}

  ingest(records: UsageRecord[]): UsageRecord[] {
    const fresh = this.db.transaction(() => this.store.putUsage(records))();
    const byProject = new Map<string, UsageRecord[]>();
    for (const r of fresh) byProject.set(r.project_id, [...(byProject.get(r.project_id) ?? []), r]);
    for (const [p, rs] of byProject) this.bus.publish(p, { type: 'usage.recorded', records: rs });
    if (fresh.length > 0) this.onChange?.('records');
    return fresh;
  }

  ingestLimitSample(s: AccountLimitSample): void {
    upsert(this.db, 'account_limit_samples', { ...s }, 'IGNORE');
    this.onChange?.('limits');
  }

  summary(q: { from: string; to: string; bucket: 'hour' | 'day'; project_id?: string | undefined }): Summary {
    const size = q.bucket === 'hour' ? HOUR : 24 * HOUR;
    const from = Date.parse(q.from);
    const to = Date.parse(q.to);
    const startOf = (t: number) => Math.floor(t / size) * size;
    const proj = q.project_id ? ' AND project_id = ?' : '';
    const args = (...xs: unknown[]) => (q.project_id ? [...xs, q.project_id] : xs);
    const recs = all<RowOf<'usage_records'>>(this.db, `SELECT * FROM usage_records WHERE at >= ? AND at < ?${proj}`, ...args(q.from, q.to));
    const steps = all<Pick<RowOf<'steps'>, 'started_at'>>(
      this.db,
      `SELECT started_at FROM steps WHERE started_at >= ? AND started_at < ?${proj}`,
      ...args(q.from, q.to),
    );

    const buckets = new Map<number, Summary['buckets'][number]>();
    const bucket = (t: number) => {
      const k = startOf(t);
      let b = buckets.get(k);
      if (!b) {
        b = {
          start: new Date(k).toISOString(),
          brain_input_tokens: 0,
          brain_output_tokens: 0,
          brain_cache_read_tokens: 0,
          vision_input_tokens: 0,
          vision_output_tokens: 0,
          cost_usd: 0,
          steps: 0,
        };
        buckets.set(k, b);
      }
      return b;
    };
    for (let t = startOf(from); t < to; t += size) bucket(t);
    for (const r of recs) {
      const b = bucket(Date.parse(r.at));
      if (r.source === 'brain') {
        b.brain_input_tokens += r.input_tokens;
        b.brain_output_tokens += r.output_tokens;
        b.brain_cache_read_tokens += r.cache_read_tokens;
      } else if (r.source === 'vision') {
        b.vision_input_tokens += r.input_tokens;
        b.vision_output_tokens += r.output_tokens;
      }
      b.cost_usd += r.cost_usd ?? 0;
    }
    for (const s of steps) bucket(Date.parse(s.started_at)).steps++;

    const account = all<RowOf<'account_limit_samples'>>(
      this.db,
      'SELECT * FROM account_limit_samples WHERE at >= ? AND at < ? ORDER BY at',
      q.from,
      q.to,
    ).map(
      (r): AccountLimitSample => ({
        id: r.id,
        at: r.at,
        source: r.source as AccountLimitSample['source'],
        five_hour_pct: r.five_hour_pct,
        seven_day_pct: r.seven_day_pct,
        five_hour_resets_at: r.five_hour_resets_at,
        seven_day_resets_at: r.seven_day_resets_at,
      }),
    );

    const personaNames = new Map<string, string>();
    for (const p of this.store.projects()) for (const per of p.personas) personaNames.set(per.id, per.name);
    const perPersona = new Map<string, { brain: number; vision: number; cost: number }>();
    for (const r of recs) {
      if (!r.persona_id) continue;
      const e = perPersona.get(r.persona_id) ?? { brain: 0, vision: 0, cost: 0 };
      const tokens = r.input_tokens + r.output_tokens;
      if (r.source === 'brain') e.brain += tokens;
      else if (r.source === 'vision') e.vision += tokens;
      e.cost += r.cost_usd ?? 0;
      perPersona.set(r.persona_id, e);
    }

    const confirmed = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM findings WHERE status IN ('confirmed', 'filed', 'duplicate') AND reported_at >= ? AND reported_at < ?${proj}`,
        )
        .get(...args(q.from, q.to)) as { n: number }
    ).n;
    const totalTokens = recs.reduce((s, r) => s + (r.source === 'embedder' ? 0 : r.input_tokens + r.output_tokens), 0);

    return {
      from: q.from,
      to: q.to,
      bucket: q.bucket,
      buckets: [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => ({ ...b, cost_usd: round(b.cost_usd) })),
      account,
      forecast: this.forecast(account),
      per_persona: [...perPersona.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([id, e]) => ({
          persona_id: id,
          name: personaNames.get(id) ?? id,
          brain_tokens: e.brain,
          vision_tokens: e.vision,
          cost_usd: round(e.cost),
        })),
      tokens_per_confirmed_finding: confirmed > 0 ? Math.round(totalTokens / confirmed) : null,
    };
  }

  /** Least-squares slope of the 7-day percent since its last reset, extrapolated to the fleet pause cap. */
  private forecast(samples: AccountLimitSample[]): Summary['forecast'] {
    const pts = samples.filter((s) => s.seven_day_pct !== null).map((s) => ({ t: Date.parse(s.at) / HOUR, y: s.seven_day_pct! }));
    // Only the segment after the last drop (a window reset) is one burn.
    let startIdx = 0;
    for (let i = 1; i < pts.length; i++) if (pts[i]!.y < pts[i - 1]!.y) startIdx = i;
    const seg = pts.slice(startIdx);
    if (seg.length < 2) return { seven_day_pct_per_hour: null, seven_day_cap_reached_at: null };
    const n = seg.length;
    const mt = seg.reduce((s, p) => s + p.t, 0) / n;
    const my = seg.reduce((s, p) => s + p.y, 0) / n;
    const den = seg.reduce((s, p) => s + (p.t - mt) ** 2, 0);
    if (den === 0) return { seven_day_pct_per_hour: null, seven_day_cap_reached_at: null };
    const slope = seg.reduce((s, p) => s + (p.t - mt) * (p.y - my), 0) / den;
    const cap = this.settings.get().usage_caps.pause_fleet_seven_day_pct;
    const last = seg.at(-1)!;
    let reached: string | null = null;
    if (slope > 0)
      reached = last.y >= cap ? new Date(last.t * HOUR).toISOString() : new Date((last.t + (cap - last.y) / slope) * HOUR).toISOString();
    return { seven_day_pct_per_hour: Math.round(slope * 1000) / 1000, seven_day_cap_reached_at: reached };
  }
}

const round = (x: number) => Math.round(x * 1e6) / 1e6;
