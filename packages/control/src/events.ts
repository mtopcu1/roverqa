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
