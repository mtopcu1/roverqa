// Each host's warm pool as its supervisor last reported it (host.status `warm`), for the Warm pool health row. Kept in
// memory: every heartbeat sends it again, so after a restart of control it is back within one heartbeat.
import { type Host, MANUAL_HOST_ID, type WarmPoolStatus } from '@roverqa/shared';
import type { HostWarmPool } from '../health/checks-warm.js';

export class WarmPools {
  private byHost = new Map<string, WarmPoolStatus>();

  /** A host.status: its warm pool, or none from a supervisor too old to send it. */
  note(hostId: string, warm: WarmPoolStatus | undefined): void {
    if (warm) this.byHost.set(hostId, warm);
    else this.byHost.delete(hostId);
  }

  /** The online hosts' pools; null when no host is added (the manual one doesn't count), so there is no row. */
  of(hosts: readonly Pick<Host, 'id' | 'name' | 'status'>[]): HostWarmPool[] | null {
    const added = hosts.filter((h) => h.id !== MANUAL_HOST_ID);
    if (!added.length) return null;
    return added.filter((h) => h.status === 'online').map((h) => ({ name: h.name, warm: this.byHost.get(h.id) ?? null }));
  }
}
