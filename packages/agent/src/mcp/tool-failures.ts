// Tool failures of one job. Each one goes to control as a `log` frame with the job id (rate-limited), so a cause
// that used to live only on the agent's stderr shows up in control's log. Repeated vision failures in a row end the
// job with a message that names the endpoint and what to check, instead of letting it run to its deadline.

import { errorMessage } from '@roverqa/shared';

/** Vision failures in a row (no vision tool call succeeding in between) that end the job. */
export const VISION_FAILURE_LIMIT = 5;
/** At most this many log frames per minute per job; the rest stay on the agent's stderr. */
export const LOG_FRAMES_PER_MINUTE = 20;

export type ToolFailureClass = 'vision' | 'control' | 'input' | 'other';

/** What kind of failure an error from a tool call is. Only `vision` counts towards ending the job. */
export function classifyToolError(e: unknown): ToolFailureClass {
  const name = (e as Error)?.name ?? '';
  const msg = errorMessage(e);
  if (name === 'ZodError') return 'input';
  if (/^vision (endpoint|call)\b/i.test(msg)) return 'vision';
  if (name === 'OfflineError' || /\bcontrol\b.*\b(unreachable|timed out|timeout)\b/i.test(msg)) return 'control';
  return 'other';
}

/** "vision endpoint 503: model is overloaded" → "503 model is overloaded". */
function visionCause(msg: string): string {
  const m = /^vision endpoint (\d{3}):\s*([\s\S]*)$/i.exec(msg);
  return (m ? `${m[1]} ${m[2]}` : msg).replace(/\s+/g, ' ').trim().slice(0, 200);
}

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
  /** Vision endpoint name, for the message that ends the job. */
  endpointName: () => string;
  /** A line for control's log (already rate-limited by the caller, or not). */
  report: (line: string) => void;
  /** Called once when vision failed VISION_FAILURE_LIMIT times in a row. */
  onGiveUp: (detail: string) => void;
  limit?: number;
}

/** Why a job ends after `inARow` failed vision calls: the same text whichever check notices the outage first. */
export function visionOutageDetail(endpointName: string, message: string, inARow: number): string {
  return (
    `vision endpoint ${endpointName} failing: ${visionCause(message)} (${inARow} calls in a row). ` +
    'Check Settings → Health → Vision, or set a fallback endpoint, then start the run again.'
  );
}

export class ToolFailures {
  private visionInARow = 0;
  /** Why the job is ending, once it gave up; tool calls after that are refused with this text. */
  ending: string | null = null;
  constructor(private readonly o: ToolFailureOptions) {}

  failed(tool: string, e: unknown): void {
    const msg = errorMessage(e);
    this.o.report(`tool ${tool} failed: ${msg.slice(0, 300)}`);
    if (classifyToolError(e) !== 'vision') return;
    this.visionInARow++;
    if (this.ending || this.visionInARow < (this.o.limit ?? VISION_FAILURE_LIMIT)) return;
    this.ending = visionOutageDetail(this.o.endpointName(), msg, this.visionInARow);
    this.o.onGiveUp(this.ending);
  }

  /** A tool call that worked: vision answered (or wasn't needed), so the streak ends. */
  succeeded(): void {
    this.visionInARow = 0;
  }
}
