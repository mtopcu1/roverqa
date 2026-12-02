// The Warm pool row (Settings → Health): each online host's warm single-use app containers, as its supervisor last
// reported them on host.status (docs/app-modes.md#warm-containers). Only while a host is added.
import type { WarmPoolStatus } from '@roverqa/shared';
import type { CheckResult } from './checks.js';

/** One online host's warm pool; `warm` null for a supervisor too old to report it. */
export interface HostWarmPool {
  name: string;
  warm: WarmPoolStatus | null;
}

/** What the Warm pool row reads (with CheckDeps, the HealthService deps). */
export interface WarmPoolDeps {
  /** Added hosts (not the manual one), null when none is added: no row. */
  warmPools?: () => HostWarmPool[] | null;
}

const pct = (x: number) => `${Math.round(x * 100)} %`;
const secs = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

/** Whether there is a row: a host is added. */
export const hasWarmPoolRow = (d: WarmPoolDeps) => (d.warmPools?.() ?? null) !== null;

/**
 * Ok while every pool that reports does its job; warn when a pool with jobs behind it has nothing warm (its containers
 * keep failing: the host's log says why). A host that keeps none (size 0) is fine: its jobs start cold.
 */
export function checkWarmPool(d: WarmPoolDeps): CheckResult {
  const pools = d.warmPools?.() ?? [];
  const reporting = pools.flatMap((p) => (p.warm ? [{ name: p.name, warm: p.warm }] : []));
  if (!pools.length) return { status: 'unknown', detail: 'no host online', metric: null };
  if (!reporting.length)
    return { status: 'unknown', detail: 'no online host reports its warm pool (an older supervisor: update it)', metric: null };
  const on = reporting.filter((p) => p.warm.size > 0);
  if (!on.length)
    return {
      status: 'ok',
      detail: 'off: every job starts its container cold. ROVERQA_WARM_APPS=<N> on a host keeps N warm per project',
      metric: null,
    };
  const empty = on.filter((p) => p.warm.warm_hit_rate !== null && p.warm.ready + p.warm.booting === 0);
  const detail = on.map((p) => `${p.name}: ${p.warm.ready} ready, ${p.warm.booting} booting of ${p.warm.size} per project`).join(' · ');
  const hits = on.flatMap((p) => (p.warm.warm_hit_rate === null ? [] : [p.warm.warm_hit_rate]));
  const p95 = Math.max(...on.map((p) => p.warm.claim_p95_ms ?? 0));
  const metric = hits.length ? `hit ${pct(Math.min(...hits))} · claim p95 ${secs(p95)}` : 'no job yet';
  if (!empty.length) return { status: 'ok', detail, metric };
  return {
    status: 'warn',
    detail: `${empty.map((p) => p.name).join(', ')}: nothing warm, so jobs start cold · ${detail}`,
    metric,
    fix: 'See the supervisor log on that host (`warm container` lines): its warm containers keep failing their readiness check',
  };
}
