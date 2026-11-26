// Brain usage meter: per-message usage adds up for a part that sends no result, and is dropped when it does.
import { describe, expect, it } from 'vitest';
import { BrainUsageMeter } from '../src/brain/usage.js';

const u = (input: number, output: number) => ({ input, output, cacheRead: 10, cacheWrite: 1 });

describe('brain usage meter', () => {
  it('adds up the messages of a part that ends without a result, once', () => {
    const m = new BrainUsageMeter();
    m.onMessage(u(5, 40), 'model-a');
    m.onMessage(u(7, 20), null);
    expect(m.flush()).toEqual({ usage: { input: 12, output: 60, cacheRead: 20, cacheWrite: 2 }, calls: 2, model: 'model-a' });
    expect(m.flush()).toBeNull();
  });

  it('drops the messages of a part that sent its result (the result carries the totals)', () => {
    const m = new BrainUsageMeter();
    m.onMessage(u(5, 40), 'model-a');
    m.onResult();
    expect(m.flush()).toBeNull();
    m.onMessage(u(1, 2), 'model-b');
    expect(m.flush()).toMatchObject({ calls: 1, model: 'model-b' });
  });
});
