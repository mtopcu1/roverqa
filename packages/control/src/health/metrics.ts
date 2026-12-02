// GET /api/v1/metrics: one snapshot of control for monitoring without shell access. Counts only: no names, URLs,
// output or secrets, so it is safe to scrape.

import { type ControlMetrics, type HealthReport, MANUAL_HOST_ID } from '@roverqa/shared';
import type { BlobRoom } from '../blobs.js';
import type { Db } from '../db/migrate.js';
import { all, one } from '../store/rows.js';
import type { Clock } from '../util/clock.js';
import { TERMINAL_JOB_SQL } from '../util/job-status.js';

/** The parts of Control the snapshot reads (Control satisfies it; kept narrow so this module does not import context). */
export interface MetricsSources {
  readonly db: Db;
  readonly clock: Clock;
  readonly health: { report(): HealthReport };
  readonly blobs: { room(): BlobRoom };
  readonly hosts: { list(): readonly { id: string; status: string }[] };
  readonly store: { agents(): readonly { status: string }[] };
  readonly runs: { waitReason(jobId: string): { code: string } | null };
}

const HOUR_MS = 60 * 60_000;
const ENDED = TERMINAL_JOB_SQL;

type Counts = Record<string, number>;
const tally = (keys: readonly string[]): Counts => {
  const out: Counts = {};
  for (const k of keys) out[k] = (out[k] ?? 0) + 1;
  return out;
};

export function controlMetrics(ctl: MetricsSources): ControlMetrics {
  const now = ctl.clock.now();
  const grouped = (sql: string, ...params: unknown[]): Counts =>
    Object.fromEntries(all<{ k: string; n: number }>(ctl.db, sql, ...params).map((r) => [r.k, r.n]));
  const endedSince = (ms: number) =>
    grouped(
      `SELECT status AS k, COUNT(*) AS n FROM jobs WHERE status IN ${ENDED} AND ended_at >= ? GROUP BY status`,
      new Date(now.getTime() - ms).toISOString(),
    );
  const queued = all<{ id: string }>(ctl.db, "SELECT id FROM jobs WHERE status = 'queued'").map((j) => j.id);
  const report = ctl.health.report();
  const room = ctl.blobs.room();
  const hosts = ctl.hosts.list().filter((h) => h.id !== MANUAL_HOST_ID);
  const agents = ctl.store.agents();
  return {
    at: now.toISOString(),
    queue: { queued: queued.length, by_wait_reason: tally(queued.map((id) => ctl.runs.waitReason(id)?.code ?? 'none')) },
    jobs: {
      active: grouped(`SELECT status AS k, COUNT(*) AS n FROM jobs WHERE status NOT IN ${ENDED} GROUP BY status`),
      ended_last_hour: endedSince(HOUR_MS),
      ended_last_day: endedSince(24 * HOUR_MS),
    },
    health: { summary: report.summary, checks: Object.fromEntries(report.checks.map((c) => [c.id, c.status])) },
    storage: {
      db_bytes: one<{ n: number }>(ctl.db, 'SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()')?.n ?? 0,
      blob_bytes: room.usedBytes,
      blob_quota_bytes: room.quotaBytes,
    },
    agents: { total: agents.length, by_status: tally(agents.map((a) => a.status)) },
    hosts: { total: hosts.length, by_status: tally(hosts.map((h) => h.status)) },
  };
}
