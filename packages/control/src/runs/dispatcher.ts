// Dispatch passes (caps, instance sweep, queue, timeouts), one at a time. Many events ask for one: a job ended, an agent
// came online, usage arrived, the 5 s timer. A request made inside a pass (a job the pass failed, an agent it freed)
// runs one more pass right after it, never a pass nested in it that works on the outer pass's stale lists. Every pass
// runs behind one error boundary, so a scheduler bug is logged and shown on the Control health row and never reaches
// the caller: a timer, an HTTP request or an agent frame (whose ack must not depend on the scheduler).
import type { PeriodicTasks } from '../util/periodic.js';

/** Passes one `run()` makes back to back when each asks for another; the rest waits for `soon()`. */
export const MAX_PASSES_PER_RUN = 10;
/** `soon()` calls within this window share one pass. */
export const SOON_MS = 250;
/** The task name a failing pass is recorded under (Control health row). */
export const DISPATCH_TASK = 'runs.dispatch';

export class Dispatcher {
  private passing = false;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `periodic` records a throwing pass; without it (unit tests of a bare Runs) the throw escapes. */
  constructor(
    private pass: () => void,
    private periodic: Pick<PeriodicTasks, 'wrap'> | null,
  ) {}

  /** One pass now, or right after the current one when called from inside a pass. */
  run(): void {
    if (this.passing) {
      this.again = true;
      return;
    }
    this.passing = true;
    try {
      let passes = 0;
      do {
        this.again = false;
        if (this.periodic) this.periodic.wrap(DISPATCH_TASK, this.pass)();
        else this.pass();
      } while (this.again && ++passes < MAX_PASSES_PER_RUN);
      // Still asked for more: a pass keeps causing work. Leave it to the next pass rather than spin here.
      if (this.again) this.soon();
    } finally {
      this.passing = false;
      this.again = false;
    }
  }

  /** A pass soon: calls within SOON_MS share one. For frequent events (usage reports) that need no instant dispatch. */
  soon(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, SOON_MS);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
