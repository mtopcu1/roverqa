// In-process live event bus. The SSE route subscribes per project; agent events go to every subscriber.
import type { LiveEvent } from '@roverqa/shared';

export type LiveListener = (event: LiveEvent) => void;

export class EventBus {
  private listeners = new Map<string | null, Set<LiveListener>>();
  private taps = new Set<(projectId: string | null, event: LiveEvent) => void>();

  /** projectId null = global events (agents). */
  publish(projectId: string | null, event: LiveEvent): void {
    const targets = projectId === null ? [...this.listeners.values()] : [this.listeners.get(projectId)];
    for (const set of targets) for (const l of set ?? []) l(event);
    for (const t of this.taps) t(projectId, event);
  }

  /** Every event of every project, for in-process consumers (the pipeline view re-publishes on job changes). */
  tap(listener: (projectId: string | null, event: LiveEvent) => void): () => void {
    this.taps.add(listener);
    return () => {
      this.taps.delete(listener);
    };
  }

  /** Live subscribers of a project (SSE streams). */
  listenerCount(projectId: string): number {
    return this.listeners.get(projectId)?.size ?? 0;
  }

  subscribe(projectId: string, listener: LiveListener): () => void {
    let set = this.listeners.get(projectId);
    if (!set) {
      set = new Set();
      this.listeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }
}

export interface LiveQueueOptions {
  /** Events waiting for a slow reader before it is dropped (default 1,000). */
  maxEvents?: number;
  /** Bytes of serialized events waiting before it is dropped (default 4 MiB). */
  maxBytes?: number;
  /** Called once when a limit is crossed: the queue has unsubscribed itself and holds nothing more. */
  onOverflow?: () => void;
  /** Called on every event that was queued (to wake the writer). */
  onEvent?: () => void;
}

/**
 * One SSE client's queue of a project's live events, serialized once on arrival. Bounded: a client that falls more
 * than `maxEvents` or `maxBytes` behind is dropped (the queue unsubscribes and clears itself) instead of holding
 * memory until control runs out. The client reconnects and refetches, which it does on every reconnect anyway.
 */
export class LiveQueue {
  private items: { event: string; data: string }[] = [];
  private head = 0;
  private bytes = 0;
  overflowed = false;
  private readonly unsubscribe: () => void;

  constructor(
    bus: EventBus,
    projectId: string,
    private readonly opts: LiveQueueOptions = {},
  ) {
    this.unsubscribe = bus.subscribe(projectId, (e) => this.push(e));
  }

  get size(): number {
    return this.items.length - this.head;
  }

  private push(e: LiveEvent): void {
    if (this.overflowed) return;
    const data = JSON.stringify(e);
    this.items.push({ event: e.type, data });
    this.bytes += data.length;
    if (this.size > (this.opts.maxEvents ?? 1000) || this.bytes > (this.opts.maxBytes ?? 4 * 1024 * 1024)) {
      this.overflowed = true;
      this.close();
      this.opts.onOverflow?.();
      return;
    }
    this.opts.onEvent?.();
  }

  /** The oldest queued event, or undefined when none is waiting. */
  next(): { event: string; data: string } | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head++]!;
    this.bytes -= item.data.length;
    // Drop the consumed head now and then, so reading stays O(1) per event.
    if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  close(): void {
    this.unsubscribe();
    this.items = [];
    this.head = 0;
    this.bytes = 0;
  }
}
