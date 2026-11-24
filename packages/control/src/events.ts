// In-process live event bus. The SSE route subscribes per project; agent events go to every subscriber.
import type { LiveEvent } from '@roverqa/shared';

export type LiveListener = (event: LiveEvent) => void;

export class EventBus {
  private listeners = new Map<string | null, Set<LiveListener>>();

  /** projectId null = global events (agents). */
  publish(projectId: string | null, event: LiveEvent): void {
    const targets = projectId === null ? [...this.listeners.values()] : [this.listeners.get(projectId)];
    for (const set of targets) for (const l of set ?? []) l(event);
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
