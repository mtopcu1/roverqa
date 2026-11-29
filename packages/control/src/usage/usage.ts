// Usage ingest (UsageRecord, AccountLimitSample) and the four-chart summary (spec §11). Caps: caps.ts.
import {
  type AccountLimitSample,
  type ApiResponse,
  type Finding,
  summarizeUsage,
  type UsageRecord,
  type UsageSummaryRecord,
} from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { SettingsStore } from '../settings.js';
import type { RawStore } from '../store/raw.js';
import { all, type RowOf, upsert } from '../store/rows.js';

type Summary = ApiResponse<'getUsageSummary'>;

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
    const proj = q.project_id ? ' AND project_id = ?' : '';
    const args = (...xs: unknown[]) => (q.project_id ? [...xs, q.project_id] : xs);
    // SQL groups usage rows and steps by UTC hour (summarizeUsage folds hours into days), walking indexes in hour
    // order, so a busy week reads as many rows as a quiet one. Each group's earliest time stands for its hour.
    const hour = (col: string) =>
      `substr(${col}, 1, 13) >= substr(?, 1, 13) AND substr(${col}, 1, 13) <= substr(?, 1, 13) AND ${col} >= ? AND ${col} < ?${proj}`;
    const window = args(q.from, q.to, q.from, q.to);
    const records = all<UsageSummaryRecord>(
      this.db,
      `SELECT MIN(at) AS at, source, persona_id, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
         SUM(cache_read_tokens) AS cache_read_tokens, SUM(cost_usd) AS cost_usd, SUM(purpose = 'health_check') AS health_calls
       FROM usage_records WHERE ${hour('at')} GROUP BY substr(at, 1, 13), source, persona_id`,
      ...window,
    );
    const stepsAt = all<{ at: string; n: number }>(
      this.db,
      `SELECT MIN(started_at) AS at, COUNT(*) AS n FROM steps WHERE ${hour('started_at')} GROUP BY substr(started_at, 1, 13)`,
      ...window,
    );
    const findings = all<Pick<Finding, 'status' | 'reported_at'> & { n: number }>(
      this.db,
      `SELECT status, MIN(reported_at) AS reported_at, COUNT(*) AS n FROM findings
       WHERE reported_at >= ? AND reported_at < ?${proj} GROUP BY status`,
      ...args(q.from, q.to),
    );
    const limits = all<RowOf<'account_limit_samples'>>(
      this.db,
      `SELECT * FROM account_limit_samples WHERE at >= ? AND at < ?`,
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
    // The window's edges and the maths are summarizeUsage's (shared), so the dashboard's demo data sums the same way.
    return summarizeUsage({
      records,
      limits,
      stepsAt,
      findings,
      personas: this.store.projects().flatMap((p) => p.personas),
      from: q.from,
      to: q.to,
      bucket: q.bucket,
      capPct: this.settings.get().usage_caps.pause_fleet_seven_day_pct,
    });
  }
}
