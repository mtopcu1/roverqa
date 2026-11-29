// Tool failures of one job. Each one goes to control as a `log` frame with the job id (rate-limited), so a cause
// that used to live only on the agent's stderr shows up in control's log. Once the job is ending (a vision outage,
// vision/outage.ts), further tool calls are refused with the reason.

import { errorMessage } from '@roverqa/shared';

/** At most this many log frames per minute per job; the rest stay on the agent's stderr. */
export const LOG_FRAMES_PER_MINUTE = 20;

/** Rate-limited forwarder: `limit` lines per rolling minute, then one "more suppressed" note per minute. */
export function rateLimited(send: (line: string) => void, limit = LOG_FRAMES_PER_MINUTE, now: () => number = Date.now) {
  let windowStart = 0;
  let count = 0;
  let suppressed = false;
  return (line: string) => {
    const t = now();
    if (t - windowStart >= 60_000) {
      windowStart = t;
      count = 0;
      suppressed = false;
    }
    if (count < limit) {
      count++;
      send(line);
    } else if (!suppressed) {
      suppressed = true;
      send(`more than ${limit} warnings this minute; the rest are only in the agent's own log`);
    }
  };
}

export interface ToolFailureOptions {
  /** A line for control's log (already rate-limited by the caller, or not). */
  report: (line: string) => void;
  /** Why the job is ending (the vision outage guard's reason), or null while it runs. */
  ending: () => string | null;
}

export class ToolFailures {
  constructor(private readonly o: ToolFailureOptions) {}

  /** Why the job is ending; tool calls after that are refused with this text. */
  get ending(): string | null {
    return this.o.ending();
  }

  failed(tool: string, e: unknown): void {
    this.o.report(`tool ${tool} failed: ${errorMessage(e).slice(0, 300)}`);
  }
}
