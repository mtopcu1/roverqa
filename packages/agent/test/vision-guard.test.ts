import { VisionEndpoint } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { guardOpenAIClient, newVisionStats, trimToLatestImage } from '../src/runtime/vision-guard.js';
import { JobSecrets } from '../src/util/secrets.js';
import { countImages, VISION_RETRY_WAITS_MS, VisionClient } from '../src/vision/client.js';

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

describe('Rover vision client', () => {
  const endpoint = VisionEndpoint.parse({
    id: 'vep_test0001',
    name: 'mock',
    base_url: 'http://vision.test/v1',
    api_key_ref: 'env:X',
    model: 'm',
    family: 'qwen3-vl',
  });
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { content: 'yes' } }] }), { status: 200 });
  const busy = (status: number, headers: Record<string, string> = {}) => new Response('busy', { status, headers });

  it('retries a busy endpoint (429/5xx) twice, honouring Retry-After', async () => {
    const answers = [busy(429, { 'retry-after': '2' }), busy(503), ok()];
    const waits: number[] = [];
    const c = new VisionClient(endpoint, new JobSecrets([], {}), (async () => answers.shift()!) as typeof fetch, async (ms) => {
      waits.push(ms);
    });
    expect((await c.call(Buffer.from('png'), 'q')).text).toBe('yes');
    expect(waits).toEqual([2_000, VISION_RETRY_WAITS_MS[1]]);
  });

  it('gives up after the retries and does not retry other errors', async () => {
    let calls = 0;
    const always = (status: number) =>
      new VisionClient(
        endpoint,
        new JobSecrets([], {}),
        (async () => {
          calls++;
          return busy(status);
        }) as typeof fetch,
        async () => {},
      );
    await expect(always(429).call(Buffer.from('png'), 'q')).rejects.toThrow('vision rate limit (429)');
    expect(calls).toBe(1 + VISION_RETRY_WAITS_MS.length);
    calls = 0;
    await expect(always(401).call(Buffer.from('png'), 'q')).rejects.toThrow('vision auth (401)');
    expect(calls).toBe(1);
  });

  it('retries a 500 like a busy answer (a gateway passing on an upstream hiccup)', async () => {
    let calls = 0;
    const c = new VisionClient(
      endpoint,
      new JobSecrets([], {}),
      (async () => (++calls === 1 ? busy(500) : ok())) as typeof fetch,
      async () => {},
    );
    expect((await c.call(Buffer.from('png'), 'q')).text).toBe('yes');
    expect(calls).toBe(2);
  });
});
