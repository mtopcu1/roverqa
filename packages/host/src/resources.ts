// What host.status reports about the machine: CPUs and load, memory, and the disk the state dir is on.
import { statfsSync } from 'node:fs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import type { HostResources } from '@roverqa/shared';

export function measureResources(dir: string, now: Date): HostResources {
  const n = Math.max(1, cpus().length);
  let disk = { total: 0, free: 0 };
  try {
    const s = statfsSync(dir);
    disk = { total: Math.round((s.blocks * s.bsize) / 1048576), free: Math.round((s.bavail * s.bsize) / 1048576) };
  } catch {
    // unknown
  }
  const mb = (b: number) => Math.round(b / 1048576);
  return {
    cpu_count: n,
    cpu_load_pct: Math.min(100, Math.max(0, Math.round(((loadavg()[0] ?? 0) / n) * 100))),
    mem_total_mb: mb(totalmem()),
    mem_used_mb: mb(totalmem() - freemem()),
    disk_total_mb: disk.total,
    disk_free_mb: disk.free,
    measured_at: now.toISOString(),
  };
}
