import { describe, expect, it } from 'vitest';
import { classifyToolError, rateLimited, ToolFailures, VISION_FAILURE_LIMIT } from '../src/mcp/tool-failures.js';

const visionDown = () => new Error('vision endpoint 429: rate limited upstream');

describe('tool failures', () => {
  it('classifies vision, control and input errors', () => {
    expect(classifyToolError(visionDown())).toBe('vision');
    expect(classifyToolError(Object.assign(new Error('control is unreachable'), { name: 'OfflineError' }))).toBe('control');
    expect(classifyToolError(Object.assign(new Error('bad'), { name: 'ZodError' }))).toBe('input');
    expect(classifyToolError(new Error('element not found'))).toBe('other');
  });

  it('gives up only after vision failed that many times in a row', () => {
    const why: string[] = [];
    const lines: string[] = [];
    const f = new ToolFailures({ endpointName: () => 'Hosted VL', report: (l) => lines.push(l), onGiveUp: (w) => why.push(w) });
    for (let i = 0; i < VISION_FAILURE_LIMIT - 1; i++) f.failed('look', visionDown());
    f.succeeded();
    for (let i = 0; i < VISION_FAILURE_LIMIT - 1; i++) f.failed('look', visionDown());
    f.failed('act', new Error('element not found'));
    expect(why).toEqual([]);
    f.failed('look', visionDown());
    f.failed('look', visionDown());
    expect(why).toEqual([
      `vision endpoint Hosted VL failing: 429 rate limited upstream (${VISION_FAILURE_LIMIT} calls in a row). Check Settings → Health → Vision, or set a fallback endpoint, then start the run again.`,
    ]);
    expect(f.ending).toBe(why[0]);
    expect(lines).toHaveLength(2 * (VISION_FAILURE_LIMIT - 1) + 3);
  });

  it('rate-limits lines per minute and says once that the rest were dropped', () => {
    let t = 0;
    const out: string[] = [];
    const send = rateLimited(
      (l) => out.push(l),
      3,
      () => t,
    );
    for (let i = 0; i < 6; i++) send(`w${i}`);
    expect(out).toEqual(['w0', 'w1', 'w2', "more than 3 warnings this minute; the rest are only in the agent's own log"]);
    t = 60_000;
    send('later');
    expect(out.at(-1)).toBe('later');
  });
});
