// Vision cost rule 2, enforced on Midscene's own model calls: every request carries at most ONE image.
// Midscene 1.18 already keeps only the latest screenshot in non-deepThink planning (`imagesIncludeCount = 1`);
// this guard verifies that on every call, trims anything older if a future version regresses, and records the
// prompt size so the 16k overflow from spike S0 shows up in the numbers.
import { countImages } from '../vision/client.js';
import type { VisionCallStats } from './hands.js';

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

/** Wrap an OpenAI client instance so chat.completions.create goes through the guard. For Midscene's createOpenAIClient. */
export function guardOpenAIClient<T extends { chat: { completions: { create: (...a: never[]) => unknown } } }>(
  client: T,
  stats: VisionCallStats,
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
    const res = (await original(body, ...rest)) as { usage?: { prompt_tokens?: number } } | AsyncIterable<unknown>;
    const usage = (res as { usage?: { prompt_tokens?: number } })?.usage;
    if (usage?.prompt_tokens) stats.maxPromptTokens = Math.max(stats.maxPromptTokens, usage.prompt_tokens);
    return res;
  };
  return client;
}
