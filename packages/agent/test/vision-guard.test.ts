import { describe, expect, it } from 'vitest';
import { guardOpenAIClient, newVisionStats, trimToLatestImage } from '../src/runtime/vision-guard.js';
import { countImages } from '../src/vision/client.js';

const img = (n: number) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(n)}` } });

describe('one image per Midscene call (vision cost rule 2)', () => {
  it('keeps only the latest image in a re-planning history', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'first' }, img(1)] },
      { role: 'assistant', content: 'plan 1' },
      { role: 'user', content: [{ type: 'text', text: 'second' }, img(2)] },
    ];
    expect(countImages({ messages })).toBe(2);
    expect(trimToLatestImage(messages)).toBe(1);
    expect(countImages({ messages })).toBe(1);
    expect((messages[3]!.content as { type: string }[])[1]!.type).toBe('image_url');
  });

  it('wraps an OpenAI-like client, counts images and records prompt size', async () => {
    const seen: number[] = [];
    const client = {
      chat: {
        completions: {
          create: async (body: { messages: unknown[] }) => {
            seen.push(countImages(body));
            return { usage: { prompt_tokens: 9000 } };
          },
        },
      },
    };
    const stats = newVisionStats();
    const guarded = guardOpenAIClient(client as never, stats) as typeof client;
    await guarded.chat.completions.create({ messages: [{ role: 'user', content: [img(1), img(2), img(3)] }] });
    await guarded.chat.completions.create({ messages: [{ role: 'user', content: [img(1)] }] });
    expect(seen).toEqual([1, 1]);
    expect(stats).toMatchObject({ calls: 2, maxImagesSeen: 3, trimmed: 1, maxPromptTokens: 9000 });
  });
});
