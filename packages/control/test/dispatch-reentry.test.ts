// The dispatcher runs one pass at a time behind one error boundary: a dispatch asked for from inside a pass (a job a
// pass failed, an agent it freed) runs right after that pass, never nested in it, and a pass that throws is logged
// and shown on the Control health row instead of reaching its caller (a timer, an HTTP request or an agent frame).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DISPATCH_TASK, MAX_PASSES_PER_RUN } from '../src/runs/dispatcher.js';
import { ManualClock } from '../src/util/clock.js';
import { FakeAgent } from './fake-agent.js';
import { serverControl, testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';

describe('one dispatch pass at a time', () => {
  let t: ReturnType<typeof testControl>;
  afterEach(() => t.close());

  /** Replace the caps check (the first step of a pass) with one that runs `each` on every pass. */
  function capsSpy(each: (pass: number) => void) {
    const caps = t.ctl.runs.caps!;
    let depth = 0;
    let maxDepth = 0;
    let passes = 0;
    t.ctl.runs.caps = {
      canDispatch: (job) => caps.canDispatch(job),
      evaluate: () => {
        depth++;
        maxDepth = Math.max(maxDepth, depth);
        try {
          each(++passes);
        } finally {
          depth--;
        }
      },
    };
    return { passes: () => passes, maxDepth: () => maxDepth };
  }

  it('a dispatch asked for inside a pass runs after it, not inside it', () => {
    t = testControl();
    const spy = capsSpy((pass) => {
      if (pass === 1) {
        t.ctl.runs.tick();
        t.ctl.runs.tick();
      }
    });
    t.ctl.runs.tick();
    // Two calls during the first pass ask for one more pass, which runs before tick() returns.
    expect(spy.passes()).toBe(2);
    expect(spy.maxDepth()).toBe(1);
  });

  it('a pass that keeps asking for another stops after a bounded number and leaves the rest to the next tick', () => {
    t = testControl();
    const spy = capsSpy(() => t.ctl.runs.tick());
    t.ctl.runs.tick();
    expect(spy.passes()).toBeGreaterThan(1);
    expect(spy.passes()).toBe(MAX_PASSES_PER_RUN);
    expect(spy.maxDepth()).toBe(1);
  });

  it('a pass that throws is recorded, not thrown, and the next good pass clears it', () => {
    const lines: { msg: string; f?: Record<string, unknown> }[] = [];
    t = testControl({ log: (_level, msg, f) => lines.push({ msg, f }) });
    let fail = true;
    capsSpy(() => {
      if (fail) throw new Error('stored row no longer parses');
    });
    expect(() => t.ctl.runs.tick()).not.toThrow();
    expect(t.ctl.periodic.failing()).toEqual([
      expect.objectContaining({ task: DISPATCH_TASK, error: 'stored row no longer parses', count: 1 }),
    ]);
    expect(lines.some((l) => l.msg === 'periodic task failed' && l.f?.task === DISPATCH_TASK)).toBe(true);
    fail = false;
    t.ctl.runs.tick();
    expect(t.ctl.periodic.failing()).toEqual([]);
  });

  it('after a throw the dispatcher is not stuck: the next call runs a pass', () => {
    t = testControl({ log: () => {} });
    let n = 0;
    capsSpy(() => {
      if (++n === 1) throw new Error('once');
    });
    t.ctl.runs.tick();
    t.ctl.runs.tick();
    expect(n).toBe(2);
  });
});

describe('agent frames do not depend on the dispatcher', () => {
  let srv: Awaited<ReturnType<typeof serverControl>>;
  const clock = new ManualClock('2026-11-24T10:00:00.000Z');
  beforeEach(async () => {
    srv = await serverControl({ clock, log: () => {} });
  });
  afterEach(async () => {
    await srv.cleanup();
  });

  it('an account-limits frame is stored and acked, and the socket stays open, while a pass throws', async () => {
    const agent = new FakeAgent({ url: srv.url, token: srv.agentToken });
    await agent.connect();
    srv.control.runs.caps = {
      canDispatch: () => true,
      evaluate: () => {
        throw new Error('scheduler bug');
      },
    };
    const sample = { ...fixtures().account_limits[0]!, id: 'lim_reentry0001', at: clock.now().toISOString() };
    const seq = agent.durable('account_limits', { sample });
    await agent.acked(seq);
    expect(agent.connected).toBe(true);
    expect(agent.closeCode).toBeNull();
    expect(srv.control.db.prepare('SELECT id FROM account_limit_samples WHERE id = ?').get('lim_reentry0001')).toBeTruthy();
    expect(srv.control.periodic.failing().map((f) => f.task)).toContain(DISPATCH_TASK);
  });
});
