// OpenAI-compatible vision client for Rover's own calls (describe, symptom check, grey zone, deep-locate).
// Vision cost rule 2: every call is stateless and carries exactly ONE image. There is no conversation history.
import type { InfraError, VisionEndpoint } from '@roverqa/shared';
import { firstJson } from '../util/json.js';
import { JobSecrets } from '../util/secrets.js';
import { InfraFailure, infraError, infraFromHttp, infraFromThrown } from './infra.js';

export interface VisionCallOptions {
  temperature?: number;
  maxTokens?: number;
  /** Ask the server for a JSON object (vLLM / Ollama honour `response_format`). */
  json?: boolean;
  signal?: AbortSignal;
}

export interface VisionCallResult {
  text: string;
  /** Hidden reasoning the server returned (should be empty for an instruct model). */
  reasoning: string | null;
  usage: { input: number; output: number };
  ms: number;
  model: string;
  /** The server's finish_reason (`stop`, `length`, …); null when it sent none. */
  finishReason?: string | null;
}

export interface VisionCaller {
  readonly endpoint: VisionEndpoint;
  /** One stateless call with exactly one image. */
  call(image: Buffer, prompt: string, opts?: VisionCallOptions): Promise<VisionCallResult>;
  /**
   * A model call made without `call` (the hands' own, by Midscene): null for an answer, else the refusal. The job's
   * outage guard counts it (vision/outage.ts); other callers ignore it.
   */
  recordModelCall?(refusal: InfraError | null): void;
}

/** Counts the images in an OpenAI chat request body. Used to enforce the one-image rule everywhere. */
export function countImages(body: unknown): number {
  let n = 0;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
    } else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (o.type === 'image_url' || o.type === 'input_image' || o.type === 'image') n++;
      else for (const x of Object.values(o)) walk(x);
    }
  };
  walk((body as { messages?: unknown })?.messages ?? body);
  return n;
}

/**
 * Statuses a hosted endpoint answers when it is busy for a moment (shared provider pools, gateways). 500 too: gateways
 * pass an upstream hiccup on as a 500, and a real outage still fails after the retries (and counts towards
 * vision/outage.ts).
 */
const TRANSIENT = new Set([429, 500, 502, 503, 504]);
/** Retries of a transient answer, and the waits before them (a Retry-After up to 10 s wins). */
export const VISION_RETRY_WAITS_MS = [1_000, 3_000];

export class VisionClient implements VisionCaller {
  constructor(
    readonly endpoint: VisionEndpoint,
    /** The job's own secrets: the API key is resolved from them on every call. */
    private readonly secrets: JobSecrets = new JobSecrets(),
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  get apiKey(): string {
    return this.secrets.resolve(this.endpoint.api_key_ref) ?? 'none';
  }

  async call(image: Buffer, prompt: string, opts: VisionCallOptions = {}): Promise<VisionCallResult> {
    const body = {
      model: this.endpoint.model,
      temperature: opts.temperature ?? 0,
      max_tokens: opts.maxTokens ?? 600,
      ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      // Instruct models ignore this; hybrid Qwen3 templates switch thinking off with it (spike S0: thinking was
      // the main latency cost).
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${image.toString('base64')}` } },
            { type: 'text', text: prompt },
          ],
        },
      ],
    };
    if (countImages(body) !== 1) throw new Error('vision call must carry exactly one image');
    const t0 = Date.now();
    const signal = opts.signal ?? AbortSignal.timeout(this.endpoint.request_timeout_ms);
    const send = () =>
      this.fetchImpl(`${this.endpoint.base_url.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
    const src = { service: 'vision', endpoint: this.endpoint.id } as const;
    try {
      let res = await send();
      for (const wait of VISION_RETRY_WAITS_MS) {
        if (!TRANSIENT.has(res.status) || signal.aborted) break;
        const after = Number(res.headers.get('retry-after'));
        await res.text().catch(() => '');
        await this.sleep(after > 0 && after <= 10 ? after * 1000 : wait);
        res = await send();
      }
      if (!res.ok) {
        const text = await res.text();
        const message = `vision endpoint ${res.status}: ${text.slice(0, 300)}`;
        const infra = infraFromHttp(src, res.status, text);
        throw infra ? new InfraFailure(infra, { cause: new Error(message) }) : new Error(message);
      }
      return this.answer(await res.json(), t0, src);
    } catch (e) {
      // Our own stop says nothing about the endpoint; anything else that is the service's doing is typed.
      if (e instanceof InfraFailure || opts.signal?.aborted) throw e;
      const infra = infraFromThrown(src, e);
      throw infra ? new InfraFailure(infra, { cause: e }) : e;
    }
  }

  private answer(body: unknown, t0: number, src: { service: 'vision'; endpoint: string }): VisionCallResult {
    const j = body as {
      model?: string;
      error?: { message?: string; code?: number | string } | string;
      choices?: {
        message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null };
        finish_reason?: string | null;
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    // A 200 without a choice is an error, not an empty answer (an empty answer would read as "unclear" at best). Some
    // gateways answer a refusal this way, with an `error` object and its real status as `code`.
    if (!j.choices?.length) {
      const said = typeof j.error === 'string' ? j.error : j.error?.message;
      const code = typeof j.error === 'object' ? Number(j.error?.code) : Number.NaN;
      const refused =
        Number.isInteger(code) && code >= 400 && code <= 599 ? infraFromHttp(src, code, JSON.stringify({ error: j.error })) : null;
      throw new InfraFailure(refused ?? infraError(src, 'server', said || 'answered without a choice (empty choices)'));
    }
    const choice = j.choices[0]!;
    const msg = choice.message ?? {};
    return {
      text: msg.content ?? '',
      reasoning: msg.reasoning_content ?? msg.reasoning ?? null,
      usage: { input: j.usage?.prompt_tokens ?? 0, output: j.usage?.completion_tokens ?? 0 },
      ms: Date.now() - t0,
      model: j.model ?? this.endpoint.model,
      finishReason: choice.finish_reason ?? null,
    };
  }
}

/**
 * First JSON object in a model reply (models sometimes wrap it in prose or code fences); null when none parses.
 * The first balanced `{…}` wins: two objects in one reply are not merged into one unparseable span.
 */
export function extractJson(text: string): unknown | null {
  return firstJson(text) ?? null;
}
