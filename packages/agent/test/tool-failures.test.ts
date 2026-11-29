import { describe, expect, it } from 'vitest';
import { rateLimited, ToolFailures } from '../src/mcp/tool-failures.js';

describe('tool failures', () => {
  it('tells control each failure, and reads the ending reason from the outage guard', () => {
    const lines: string[] = [];
    let down: string | null = null;
    const f = new ToolFailures({ report: (l) => lines.push(l), ending: () => down });
    f.failed('look', new Error('vision endpoint 429: rate limited upstream'));
    f.failed('act', new Error('element not found'));
    expect(lines).toEqual(['tool look failed: vision endpoint 429: rate limited upstream', 'tool act failed: element not found']);
    expect(f.ending).toBeNull();
    down = 'vision endpoint X failing';
    expect(f.ending).toBe('vision endpoint X failing');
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
