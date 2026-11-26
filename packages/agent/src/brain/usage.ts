// Brain usage per API call. claude reports a part's totals only in its final `result` event; a part that is killed
// (the job's deadline, a stop) never sends one. The meter adds up the per-message usage of the current part, so what
// was spent is still recorded when no result comes.
import type { StreamUsage } from './stream.js';

export interface PendingUsage {
  usage: StreamUsage;
  /** API calls (assistant messages) in the part so far. */
  calls: number;
  model: string | null;
}

export class BrainUsageMeter {
  private pending: PendingUsage | null = null;

  /** One assistant message's usage (emitted once per message id). */
  onMessage(usage: StreamUsage, model: string | null): void {
    this.pending ??= { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, calls: 0, model: null };
    const p = this.pending;
    p.usage = {
      input: p.usage.input + usage.input,
      output: p.usage.output + usage.output,
      cacheRead: p.usage.cacheRead + usage.cacheRead,
      cacheWrite: p.usage.cacheWrite + usage.cacheWrite,
    };
    p.calls++;
    p.model = model ?? p.model;
  }

  /** The part ended with a `result`: its totals are recorded from there, so the messages are dropped. */
  onResult(): void {
    this.pending = null;
  }

  /** A part that ended without a `result` (a new part started, or the brain stopped): what it spent, once. */
  flush(): PendingUsage | null {
    const p = this.pending;
    this.pending = null;
    return p && p.calls > 0 ? p : null;
  }
}
