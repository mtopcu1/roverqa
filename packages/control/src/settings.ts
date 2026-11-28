// Global settings (the API's Settings view), stored per key in the `settings` table. Defaults come from the
// control config file; PATCH /settings overrides keys.
import { type ControlConfig, mergePatch, Settings, type SettingsPatch } from '@roverqa/shared';
import type { Db } from './db/migrate.js';
import { all, json, upsert } from './store/rows.js';
import type { Clock } from './util/clock.js';

export type SettingsT = Settings;
const KEYS = ['brain', 'vision_endpoints', 'vision_cost', 'timeouts', 'usage_caps', 'findings', 'embedder'] as const;

export class SettingsStore {
  private cache: SettingsT | null = null;
  constructor(
    private db: Db,
    private clock: Clock,
    private defaults: ControlConfig,
  ) {}

  get(): SettingsT {
    if (this.cache) return this.cache;
    const stored = Object.fromEntries(
      all<{ key: string; value_json: string }>(this.db, 'SELECT key, value_json FROM settings').map((r) => [
        r.key,
        JSON.parse(r.value_json),
      ]),
    );
    const base = Object.fromEntries(KEYS.map((k) => [k, this.defaults[k]]));
    this.cache = Settings.parse({ ...base, ...Object.fromEntries(KEYS.filter((k) => k in stored).map((k) => [k, stored[k]])) });
    return this.cache;
  }

  /** A deep partial update (PATCH semantics): nested fields not in `patch` keep their stored values. */
  update(patch: SettingsPatch): SettingsT {
    const next = Settings.parse(mergePatch(this.get(), patch));
    const now = this.clock.now().toISOString();
    this.db.transaction(() => {
      for (const k of KEYS) if (patch[k] !== undefined) upsert(this.db, 'settings', { key: k, value_json: json(next[k]), updated_at: now });
    })();
    this.cache = next;
    return next;
  }

  /** Raw key/value for internal values that are not part of the Settings view. */
  getInternal(key: string): string | null {
    const r = this.db.prepare('SELECT value_json FROM settings WHERE key = ?').get(`internal:${key}`) as { value_json: string } | undefined;
    return r ? (JSON.parse(r.value_json) as string) : null;
  }
  setInternal(key: string, value: string): void {
    upsert(this.db, 'settings', { key: `internal:${key}`, value_json: json(value), updated_at: this.clock.now().toISOString() });
  }
}
