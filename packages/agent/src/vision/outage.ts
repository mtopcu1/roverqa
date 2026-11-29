// A vision endpoint that keeps failing during a job (exploration or repro): the job ends `failed` with the reason,
// instead of carrying on blind and ending `completed` with nothing found. The one outage detector of a job: Rover's own
// calls (describe, checks, gate), the browser's (deep-locate), the repro replay and its brain attempt all go through it.
import { errorMessage } from '@roverqa/shared';
import type { VisionCaller, VisionCallOptions, VisionCallResult } from './client.js';

/** Consecutive failed vision calls (each already retried on a busy answer) that count as an outage. */
export const VISION_OUTAGE_LIMIT = 5;

/** "vision endpoint 503: model is overloaded" → "503 model is overloaded". */
function visionCause(msg: string): string {
  const m = /^vision endpoint (\d{3}):\s*([\s\S]*)$/i.exec(msg);
  return (m ? `${m[1]} ${m[2]}` : msg).replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Why a job ends after `inARow` failed vision calls. */
export function visionOutageDetail(endpointName: string, message: string, inARow: number): string {
  return (
    `vision endpoint ${endpointName} failing: ${visionCause(message)} (${inARow} calls in a row). ` +
    'Check Settings → Health → Vision, or set a fallback endpoint, then start the run again.'
  );
}

/**
 * Counts failed vision calls in a row: an HTTP error, a refused connection, a timeout. Any answer resets the count.
 */
export class VisionOutageGuard implements VisionCaller {
  /** The job's one guard: `vision` itself when it is already one (a repro's brain attempt runs inside the repro job). */
  static once(vision: VisionCaller, onDown: (reason: string) => void): VisionOutageGuard {
    return vision instanceof VisionOutageGuard ? vision : new VisionOutageGuard(vision, onDown);
  }

  private failures = 0;
  /** Set once the limit is reached: the reason the job fails with. */
  down: string | null = null;

  constructor(
    private readonly inner: VisionCaller,
    private readonly onDown: (reason: string) => void,
    private readonly limit = VISION_OUTAGE_LIMIT,
  ) {}

  get endpoint() {
    return this.inner.endpoint;
  }

  async call(image: Buffer, prompt: string, opts?: VisionCallOptions): Promise<VisionCallResult> {
    try {
      const r = await this.inner.call(image, prompt, opts);
      this.failures = 0;
      return r;
    } catch (e) {
      // A call we aborted ourselves (a stop) says nothing about the endpoint.
      if (!opts?.signal?.aborted && ++this.failures >= this.limit && !this.down) {
        this.down = visionOutageDetail(this.inner.endpoint.name, errorMessage(e), this.failures);
        this.onDown(this.down);
      }
      throw e;
    }
  }
}
