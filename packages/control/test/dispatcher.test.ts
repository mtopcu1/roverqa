// The dispatcher on its own: passes never nest, a request during a pass adds exactly one pass, a pass that keeps
// asking is cut off and resumed later, `soon()` coalesces, `close()` cancels, and the error boundary records a throw.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DISPATCH_TASK, Dispatcher, MAX_PASSES_PER_RUN, SOON_MS } from '../src/runs/dispatcher.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('Dispatcher', () => {
  it('runs one pass per call when nothing asks for more', () => {
    const pass = vi.fn();
    const d = new Dispatcher(pass, null);
    d.run();
    d.run();
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it('a request during a pass runs one more pass after it, however many requests', () => {
    let depth = 0;
    const seen: number[] = [];
    let n = 0;
    const d: Dispatcher = new Dispatcher(() => {
      depth++;
      seen.push(depth);
      if (++n === 1) for (let i = 0; i < 5; i++) d.run();
      depth--;
    }, null);
    d.run();
    expect(seen).toEqual([1, 1]);
  });

  it('cuts off a pass that always asks for another and resumes it on the next timer', () => {
    vi.useFakeTimers();
    let n = 0;
    const d: Dispatcher = new Dispatcher(() => {
      n++;
      d.run();
    }, null);
    d.run();
    expect(n).toBe(MAX_PASSES_PER_RUN);
    vi.advanceTimersByTime(SOON_MS);
    expect(n).toBe(2 * MAX_PASSES_PER_RUN);
    d.close();
  });

  it('runs the passes asked for up to the limit with no timer left behind', () => {
    vi.useFakeTimers();
    let n = 0;
    const d: Dispatcher = new Dispatcher(() => {
      if (++n < MAX_PASSES_PER_RUN) d.run();
    }, null);
    d.run();
    expect(n).toBe(MAX_PASSES_PER_RUN);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('soon() calls within the window share one pass; close() cancels a pending one', () => {
    vi.useFakeTimers();
    const pass = vi.fn();
    const d = new Dispatcher(pass, null);
    d.soon();
    d.soon();
    vi.advanceTimersByTime(SOON_MS - 1);
    expect(pass).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(pass).toHaveBeenCalledTimes(1);
    d.soon();
    d.close();
    vi.advanceTimersByTime(SOON_MS);
    expect(pass).toHaveBeenCalledTimes(1);
    d.soon();
    vi.advanceTimersByTime(SOON_MS);
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it('runs each pass through the error boundary under its task name, and keeps working after a throw', () => {
    const tasks: string[] = [];
    const wrap = (task: string, fn: () => unknown) => () => {
      tasks.push(task);
      try {
        fn();
      } catch {
        // recorded
      }
    };
    let n = 0;
    const d = new Dispatcher(
      () => {
        if (++n === 1) throw new Error('boom');
      },
      { wrap },
    );
    expect(() => d.run()).not.toThrow();
    d.run();
    expect(n).toBe(2);
    expect(tasks).toEqual([DISPATCH_TASK, DISPATCH_TASK]);
  });

  it('without a boundary a throw escapes and the next call still runs a pass', () => {
    let n = 0;
    const d = new Dispatcher(() => {
      if (++n === 1) throw new Error('boom');
    }, null);
    expect(() => d.run()).toThrow('boom');
    d.run();
    expect(n).toBe(2);
  });
});
