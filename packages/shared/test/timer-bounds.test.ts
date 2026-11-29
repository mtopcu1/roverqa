// The bounds that durations from control are kept within before they reach a timer (decision H14).
import { describe, expect, it } from 'vitest';
import { boundedMs, HEARTBEAT_MAX_MS, HEARTBEAT_MIN_MS, MAX_STOP_GRACE_MS } from '../src/index.js';

describe('timer bounds', () => {
  it('boundedMs keeps a value within [min, max]; NaN takes the minimum', () => {
    expect(boundedMs(5_000, 1_000, 10_000)).toBe(5_000);
    expect(boundedMs(1, 1_000, 10_000)).toBe(1_000);
    expect(boundedMs(2 ** 31, 1_000, 10_000)).toBe(10_000);
    expect(boundedMs(Number.POSITIVE_INFINITY, 0, 10_000)).toBe(10_000);
    expect(boundedMs(Number.NaN, 0, 10_000)).toBe(0);
    expect(boundedMs(-5, 0, 10_000)).toBe(0);
  });

  it('the bounds themselves fit a Node timer', () => {
    expect(Math.max(HEARTBEAT_MAX_MS, MAX_STOP_GRACE_MS)).toBeLessThan(2 ** 31 - 1);
    expect(HEARTBEAT_MIN_MS).toBeGreaterThanOrEqual(1_000);
  });
});
