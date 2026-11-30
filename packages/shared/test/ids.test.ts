// One id generator for every package: time-ordered, prefixed, and safe to load in the browser.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { id, newId, ulid } from '../src/index.js';

describe('ids', () => {
  it('a ulid is 26 Crockford base32 chars that sort by time', () => {
    const a = ulid(1_000);
    const b = ulid(2_000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 10)).toBe('00000000Z8');
    expect(a < b).toBe(true);
    expect(ulid(1_000)).not.toBe(a);
  });

  it('newId carries the kind prefix and passes the id schema', () => {
    const job = newId('job', 5_000);
    expect(job.startsWith('job_')).toBe(true);
    expect(id('job').parse(job)).toBe(job);
    expect(newId('job', 5_000).slice(0, 14)).toBe(job.slice(0, 14));
  });

  it('uses the Web Crypto random source, not node:crypto, so the browser bundle can load it', () => {
    const src = readFileSync(new URL('../src/ids.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/node:/);
    expect(src).toMatch(/getRandomValues/);
  });
});
