// Rebuild scheduling per project. Requests coalesce: one rebuild runs, at most one waits behind it, and every request
// made meanwhile joins the waiting one (it starts after the running one and sees everything written until then).
// A deferred rebuild (after grey-zone answers applied in place) waits a delay; any rebuild that starts replaces it.
import type { Derivation } from '@roverqa/shared';

/** A grey-zone answer is applied in place at once; the replay that settles later observations waits this long. */
export const DEFERRED_REBUILD_MS = 5 * 60_000;

type Start = (reason: Derivation['reason']) => Promise<Derivation>;

export class RebuildQueue {
  private queues = new Map<string, { running: Promise<Derivation>; next?: Promise<Derivation> }>();
  private deferred = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly o: { delayMs?: number; log?: (msg: string) => void }) {}

  /** Run `start` for this project now, or join the rebuild queued behind the running one. */
  run(projectId: string, reason: Derivation['reason'], start: Start): Promise<Derivation> {
    const q = this.queues.get(projectId);
    if (q) {
      q.next ??= q.running.then(
        () => this.begin(projectId, reason, start),
        () => this.begin(projectId, reason, start),
      );
      return q.next;
    }
    return this.begin(projectId, reason, start);
  }

  /** Rebuild after the delay, once, however many requests arrive before then. */
  later(projectId: string, start: Start): void {
    if (this.deferred.has(projectId)) return;
    const t = setTimeout(() => {
      this.deferred.delete(projectId);
      this.run(projectId, 'incremental', start).catch((e: unknown) =>
        this.o.log?.(`map: deferred rebuild of ${projectId} failed: ${String(e)}`),
      );
    }, this.o.delayMs ?? DEFERRED_REBUILD_MS);
    t.unref?.();
    this.deferred.set(projectId, t);
  }

  pending(projectId: string): boolean {
    return this.deferred.has(projectId);
  }

  close(): void {
    for (const t of this.deferred.values()) clearTimeout(t);
    this.deferred.clear();
  }

  private begin(projectId: string, reason: Derivation['reason'], start: Start): Promise<Derivation> {
    const t = this.deferred.get(projectId);
    if (t) clearTimeout(t);
    this.deferred.delete(projectId);
    const running: Promise<Derivation> = start(reason).finally(() => {
      const q = this.queues.get(projectId);
      if (q?.running === running && !q.next) this.queues.delete(projectId);
    });
    this.queues.set(projectId, { running });
    return running;
  }
}
