// The health of app instances (app_instance_health): the last check of each kind per instance, as sent. A check that
// could not say is stored as that, an unknown with its reason; it is never read as healthy or as unhealthy.
import type { AppHealth } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, fromJson, json, type RowOf } from './rows.js';

type Row = RowOf<'app_instance_health'>;
const fromRow = (r: Row): AppHealth => fromJson<AppHealth>(r.health_json);

export class AppHealthStore {
  constructor(private readonly db: Db) {}

  /** Keeps a check unless a later one of the same kind is stored for the instance. Returns whether it was kept. */
  put(health: AppHealth, receivedAt: string): boolean {
    const res = this.db
      .prepare(
        `INSERT INTO app_instance_health (app_instance, check_kind, result, reporter, health_json, checked_at, received_at)
         VALUES (@app_instance, @check_kind, @result, @reporter, @health_json, @checked_at, @received_at)
         ON CONFLICT (app_instance, check_kind) DO UPDATE SET result = excluded.result, reporter = excluded.reporter,
           health_json = excluded.health_json, checked_at = excluded.checked_at, received_at = excluded.received_at
         WHERE excluded.checked_at >= app_instance_health.checked_at`,
      )
      .run({
        app_instance: health.app_instance,
        check_kind: health.check,
        result: health.result.known ? health.result.value : 'unknown',
        reporter: health.reporter,
        health_json: json(health),
        checked_at: health.at,
        received_at: receivedAt,
      });
    return res.changes > 0;
  }

  /** The last check of each kind for the instance, newest first. Empty when nobody checked it. */
  of(appInstance: string): AppHealth[] {
    return all<Row>(
      this.db,
      'SELECT * FROM app_instance_health WHERE app_instance = ? ORDER BY checked_at DESC, check_kind',
      appInstance,
    ).map(fromRow);
  }

  /** The newest check of the instance, of any kind; null when nobody checked it. */
  latest(appInstance: string): AppHealth | null {
    return this.of(appInstance)[0] ?? null;
  }

  /** Every stored check, by instance. */
  all(): AppHealth[] {
    return all<Row>(this.db, 'SELECT * FROM app_instance_health ORDER BY app_instance, checked_at DESC, check_kind').map(fromRow);
  }
}
