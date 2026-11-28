// A vision endpoint that keeps failing during exploration: the job ends `failed` with the reason, instead of the brain
// carrying on blind and the job ending `completed` with nothing found.
import { errorMessage } from '@roverqa/shared';
import { visionOutageDetail } from '../mcp/tool-failures.js';
import type { VisionCaller, VisionCallOptions, VisionCallResult } from './client.js';

/** Consecutive failed vision calls (each already retried on a busy answer) that count as an outage. */
export const VISION_OUTAGE_LIMIT = 5;

export class VisionOutageGuard implements VisionCaller {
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
