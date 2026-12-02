// Vision cost rule 2, enforced on Midscene's own model calls: every request carries at most ONE image.
// Midscene 1.18 already keeps only the latest screenshot in non-deepThink planning (`imagesIncludeCount = 1`);
// this guard verifies that on every call, trims anything older if a future version regresses, and records the
// prompt size so the 16k overflow from spike S0 shows up in the numbers.
import type { InfraError } from '@roverqa/shared';
import { countImages } from '../vision/client.js';
import { field, type InfraSource, infraError, infraFromHttp, infraFromThrown } from '../vision/infra.js';
import type { VisionCallStats } from './port.js';

type Message = { role?: string; content?: unknown };

/** Replace all but the LAST image in a chat request with a text placeholder. Returns how many were removed. */
export function trimToLatestImage(messages: Message[]): number {
  let seen = 0;
  let removed = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j] as { type?: string };
      if (part?.type === 'image_url' || part?.type === 'image' || part?.type === 'input_image') {
        seen++;
        if (seen > 1) {
          content[j] = { type: 'text', text: '(earlier screenshot omitted: one image per call)' };
          removed++;
        }
      }
    }
  }
  return removed;
}

export function newVisionStats(): VisionCallStats {
  return { calls: 0, maxImagesSeen: 0, trimmed: 0, maxPromptTokens: 0, deepLocates: 0 };
}

/**
 * Midscene's model calls, as the hands see them: `onCall(null)` after an answer, `onCall(refusal)` after a call the
 * service refused or didn't answer. Midscene wraps the SDK's error into its own task error and loses the HTTP status
 * (a provider's 402 reads as "failed to locate element"), so the refusal is typed here, where the status is still known.
 */
export interface ModelCallWatch {
  source: InfraSource;
  onCall: (refusal: InfraError | null) => void;
}

/** Midscene's own request timeout (`AIRequestTimeoutError`), which aborts the SDK call with this code as the reason. */
const MIDSCENE_TIMEOUT_CODE = 'AI_CALL_HARD_TIMEOUT';

/** Wrap an OpenAI client instance so chat.completions.create goes through the guard. For Midscene's createOpenAIClient. */
export function guardOpenAIClient<T extends { chat: { completions: { create: (...a: never[]) => unknown } } }>(
  client: T,
  stats: VisionCallStats,
  watch?: ModelCallWatch,
): T {
  const completions = client.chat.completions as unknown as {
    create: (body: { messages?: Message[] }, ...rest: unknown[]) => Promise<unknown>;
  };
  const original = completions.create.bind(completions);
  completions.create = async (body, ...rest) => {
    stats.calls++;
    const n = countImages(body);
    stats.maxImagesSeen = Math.max(stats.maxImagesSeen, n);
    if (n > 1 && Array.isArray(body.messages)) {
      trimToLatestImage(body.messages);
      stats.trimmed++;
    }
    let res: unknown;
    try {
      res = await original(body, ...rest);
    } catch (e) {
      if (watch) watch.onCall(refusalOf(watch.source, e, rest[0]));
      throw e;
    }
    watch?.onCall(watch ? answerRefusal(watch.source, res) : null);
    const promptTokens = field(field(res, 'usage'), 'prompt_tokens');
    if (typeof promptTokens === 'number' && promptTokens) stats.maxPromptTokens = Math.max(stats.maxPromptTokens, promptTokens);
    return res;
  };
  return client;
}

/** A 200 without a choice that carries an `error` (some gateways answer a refusal this way); null for a real answer. */
function answerRefusal(source: InfraSource, res: unknown): InfraError | null {
  if (!res || typeof res !== 'object' || Symbol.asyncIterator in res) return null;
  const choices = field(res, 'choices');
  const error = field(res, 'error');
  if ((Array.isArray(choices) && choices.length) || !error) return null;
  const code = Number(field(error, 'code') ?? Number.NaN);
  const said = typeof error === 'string' ? error : String(field(error, 'message') ?? 'answered without a choice');
  return (Number.isInteger(code) && infraFromHttp(source, code, JSON.stringify({ error }))) || infraError(source, 'server', said);
}

/** The refusal behind a failed SDK call; a call aborted by Midscene's own request timeout is a timeout. */
function refusalOf(source: InfraSource, e: unknown, options: unknown): InfraError | null {
  const reason = field(field(options, 'signal'), 'reason');
  if (field(reason, 'code') === MIDSCENE_TIMEOUT_CODE)
    return infraError(source, 'timeout', String(field(reason, 'message') ?? 'no answer in time'));
  return infraFromThrown(source, e);
}
