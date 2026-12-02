// A vision endpoint that refuses or keeps failing during a job (exploration, repro or verification): the job ends with
// the reason, instead of carrying on blind and ending `completed` with nothing found. The one outage detector of a job:
// Rover's own calls (describe, checks, gate), the browser's (deep-locate, and Midscene's own model calls reported by the
// hands), the repro replay and its brain attempt all go through it.
//
// A budget or auth refusal won't go away by trying again: the job ends on the first one. Anything else (rate limit,
// server, timeout, network) ends it after VISION_OUTAGE_LIMIT failed calls in a row. Either way the job ends `blocked`
// with the typed refusal (docs/reference/infra-errors.md).
import { errorMessage, holdsQueue, type InfraError, infraErrorLine } from '@roverqa/shared';
import type { VisionCaller, VisionCallOptions, VisionCallResult } from './client.js';
import { infraFromThrown } from './infra.js';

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

/** What to do about a refusal, by kind (docs/reference/infra-errors.md#troubleshooting). */
export function infraFix(e: Pick<InfraError, 'service' | 'kind'>): string {
  if (e.service === 'brain') {
    if (e.kind === 'budget') return 'Wait for the Claude usage limit to reset, then resume the run.';
    if (e.kind === 'auth')
      return 'Create a token with `claude setup-token`, save it in Settings → Secrets as CLAUDE_CODE_OAUTH_TOKEN, then resume the run.';
    return 'Start the run again later.';
  }
  if (e.service === 'app')
    return 'Check Settings → Health → Target app: it shows whether the hosts reach the app. Start the app or fix its URL, then start the run again.';
  if (e.kind === 'budget') return 'Top up the provider account, then resume the run.';
  if (e.kind === 'auth') return "Fix the endpoint's API key secret (Settings → Secrets), then resume the run.";
  return 'Check Settings → Health → Vision, or set a fallback endpoint, then start the run again.';
}

/** Why a job ends on the first budget or auth refusal. */
export function visionRefusedDetail(endpointName: string, e: InfraError): string {
  return `vision endpoint ${endpointName} refused: ${infraErrorLine(e)}. ${infraFix(e)}`;
}

/** How the job ends: the detail, and the typed refusal when a model service is the cause. */
export type OnDown = (reason: string, infra: InfraError | null) => void;

/**
 * Counts failed vision calls in a row: an HTTP error, a refused connection, a timeout. Any answer resets the count.
 * A budget or auth refusal ends the job at once.
 */
export class VisionOutageGuard implements VisionCaller {
  /** The job's one guard: `vision` itself when it is already one (a repro's brain attempt runs inside the repro job). */
  static once(vision: VisionCaller, onDown: OnDown): VisionOutageGuard {
    return vision instanceof VisionOutageGuard ? vision : new VisionOutageGuard(vision, onDown);
  }

  private failures = 0;
  /** Set once the job must end: the reason it ends with. */
  down: string | null = null;
  /** The refusal that ended the job; null when it ended on untyped errors (a 404 for a wrong model name). */
  infra: InfraError | null = null;
  /** The last refusal of any kind, until an answer comes: a step or attempt that failed on it reports it. */
  last: InfraError | null = null;

  constructor(
    private readonly inner: VisionCaller,
    private readonly onDown: OnDown,
    private readonly limit = VISION_OUTAGE_LIMIT,
  ) {}

  get endpoint() {
    return this.inner.endpoint;
  }

  async call(image: Buffer, prompt: string, opts?: VisionCallOptions): Promise<VisionCallResult> {
    try {
      const r = await this.inner.call(image, prompt, opts);
      this.recordModelCall(null);
      return r;
    } catch (e) {
      // A call we aborted ourselves (a stop) says nothing about the endpoint.
      if (!opts?.signal?.aborted) this.failed(infraFromThrown({ service: 'vision', endpoint: this.endpoint.id }, e), errorMessage(e));
      throw e;
    }
  }

  /**
   * A model call made outside `call` (Midscene's own, reported by the hands): null for an answer, else the refusal.
   * Counts like a failed `call`.
   */
  recordModelCall(infra: InfraError | null): void {
    if (!infra) {
      this.failures = 0;
      this.last = null;
      return;
    }
    this.failed(infra, infraErrorLine(infra));
  }

  private failed(infra: InfraError | null, message: string): void {
    if (infra) this.last = infra;
    if (this.down) return;
    const name = this.inner.endpoint.name;
    if (infra && holdsQueue(infra.kind)) {
      this.end(visionRefusedDetail(name, infra), infra);
      return;
    }
    if (++this.failures < this.limit) return;
    // Untyped failures (a 404 for a wrong model name, a 400 for a bad request) are a setup error, not a refusal: the
    // job fails with them instead of being blocked.
    this.end(visionOutageDetail(name, message, this.failures), infra);
  }

  private end(reason: string, infra: InfraError | null): void {
    this.down = reason;
    this.infra = infra;
    this.onDown(reason, infra);
  }
}
