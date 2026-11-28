// OpenAI-compatible vision client for Rover's own calls (describe, symptom check, grey zone, deep-locate).
// Vision cost rule 2: every call is stateless and carries exactly ONE image. There is no conversation history.
import type { VisionEndpoint } from '@roverqa/shared';
import { resolveSecretRef } from '../util/secrets.js';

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
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  get apiKey(): string {
    return resolveSecretRef(this.endpoint.api_key_ref, this.env) ?? 'none';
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
    let res = await send();
    for (const wait of VISION_RETRY_WAITS_MS) {
      if (!TRANSIENT.has(res.status) || signal.aborted) break;
      const after = Number(res.headers.get('retry-after'));
      await res.text().catch(() => '');
      await this.sleep(after > 0 && after <= 10 ? after * 1000 : wait);
      res = await send();
    }
    if (!res.ok) throw new Error(`vision endpoint ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as {
      model?: string;
      choices?: {
        message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null };
        finish_reason?: string | null;
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    // A 200 without a choice is an error, not an empty answer (an empty answer would read as "unclear" at best).
    if (!j.choices?.length) throw new Error('vision endpoint answered without a choice (empty choices)');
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
 * First JSON object in a model reply (models sometimes wrap it in prose or code fences). The first balanced
 * `{…}` wins: two objects in one reply are not merged into one unparseable span.
 */
export function extractJson(text: string): unknown | null {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = balancedEnd(text, start);
    if (end < 0) return null;
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      // Not JSON (prose with a brace): try the next one.
    }
  }
  return null;
}

/** Index of the `}` that closes the `{` at `start` (strings and escapes respected), or -1 when it never closes. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}
