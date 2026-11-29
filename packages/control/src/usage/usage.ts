// Usage ingest (UsageRecord, AccountLimitSample) and the four-chart summary (spec §11). Caps: caps.ts.
import { type AccountLimitSample, type ApiResponse, type Finding, summarizeUsage, type UsageRecord } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { EventBus } from '../events.js';
import type { SettingsStore } from '../settings.js';
import type { RawStore } from '../store/raw.js';
import { all, type RowOf, upsert, usageFromRow } from '../store/rows.js';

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
    const records = all<RowOf<'usage_records'>>(
      this.db,
      `SELECT * FROM usage_records WHERE at >= ? AND at < ?${proj}`,
      ...args(q.from, q.to),
    );
    const stepsAt = all<Pick<RowOf<'steps'>, 'started_at'>>(
      this.db,
      `SELECT started_at FROM steps WHERE started_at >= ? AND started_at < ?${proj}`,
      ...args(q.from, q.to),
    ).map((s) => s.started_at);
    const findings = all<Pick<Finding, 'status' | 'reported_at'>>(
      this.db,
      `SELECT status, reported_at FROM findings WHERE reported_at >= ? AND reported_at < ?${proj}`,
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
      records: records.map(usageFromRow),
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
