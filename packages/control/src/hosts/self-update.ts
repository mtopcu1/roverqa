// A host's supervisor self-update, after the supervisor said `restarting`: the next hello settles it, and with no
// hello at all it fails after UPDATE_RESTART_TIMEOUT_MS. A hello on the old version after a version was asked for is
// a rollback (the old container restarted), not a success.
import { HostUpdateState } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import { all, type RowOf } from '../store/rows.js';

type Update = HostUpdateState;

/** A self-update with no hello from a supervisor this long after `restarting` has failed. */
const UPDATE_RESTART_TIMEOUT_MS = 10 * 60_000;

/** The release in a version label (`v0.2.0`, `0.2.0 (abc1234)` → `0.2.0`); null for a tag that is no version (`latest`). */
function releaseOf(label: string): string | null {
  return /^v?(\d+\.\d+\.\d+\S*)/.exec(label.trim())?.[1] ?? null;
}

/** How a `restarting` self-update ends when a supervisor says hello with version `now` (it had `before`). */
function updateOutcome(requested: string | null, before: string | null, now: string): Pick<Update, 'state' | 'detail'> {
  if (before !== now) return { state: 'done', detail: `now ${now}` };
  const wanted = requested ? releaseOf(requested) : null;
  if (wanted && releaseOf(now) !== wanted) return { state: 'failed', detail: `update to ${requested} rolled back: still ${now}` };
  return { state: 'done', detail: `restarted, still ${now}` };
}

export class SelfUpdates {
  /** When each host reported `restarting` (in memory: after a control restart it counts from then). */
  private restartingSince = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly startedAt: number,
    private readonly log: (level: 'warn', msg: string, extra: Record<string, unknown>) => void,
  ) {}

  save(hostId: string, update: Update, now: number): void {
    if (update.state === 'restarting') this.restartingSince.set(hostId, now);
    else this.restartingSince.delete(hostId);
    this.db.prepare('UPDATE hosts SET update_json = ? WHERE id = ?').run(JSON.stringify(update), hostId);
  }

  /** A supervisor said hello: it settles an update that was `restarting`. */
  onHello(hostId: string, update: Update | null, before: string | null, version: string, now: number): void {
    if (update?.state === 'restarting') this.save(hostId, { ...update, ...updateOutcome(update.requested_version, before, version) }, now);
  }

  /** Periodic: fail a `restarting` update whose new supervisor never said hello (it can't start, and nothing rolled back). */
  tick(now: number): void {
    for (const r of all<Pick<RowOf<'hosts'>, 'id' | 'update_json'>>(
      this.db,
      'SELECT id, update_json FROM hosts WHERE update_json IS NOT NULL',
    )) {
      const upd = r.update_json ? HostUpdateState.safeParse(JSON.parse(r.update_json)).data : undefined;
      if (upd?.state !== 'restarting') continue;
      const since = this.restartingSince.get(r.id) ?? Math.max(Date.parse(upd.requested_at), this.startedAt);
      if (now - since < UPDATE_RESTART_TIMEOUT_MS) continue;
      const detail = `no hello from the supervisor within ${UPDATE_RESTART_TIMEOUT_MS / 60_000} min of the update to ${upd.requested_version ?? 'a new image'}`;
      this.save(r.id, { ...upd, state: 'failed', detail }, now);
      this.log('warn', 'host self-update failed', { host_id: r.id, detail });
    }
  }
}
