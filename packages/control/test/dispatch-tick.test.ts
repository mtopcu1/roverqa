// The dispatcher stays cheap under load: a burst of usage reports costs at most one dispatch pass, a pass with no
// free slot costs the same whatever the queue length, and the usage-cap measures read only new usage rows.
import type { UsageRecord } from '@roverqa/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/util/clock.js';
import { testControl } from './helpers/control.js';
import { countSql } from './helpers/sql-count.js';

const P = 'prj_taskboard';
let t: ReturnType<typeof testControl>;
afterEach(() => t.close());

function setup() {
  const clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock });
  const ctl = t.ctl;
  ctl.settings.update({
    usage_caps: { ...ctl.settings.get().usage_caps, run_max_vision_calls: 1_000_000, day_max_vision_calls: 1_000_000 },
  });
  ctl.runs.link = { isConnected: () => true, sendDurable: () => {} };
  let n = 0;
  const usage = (jobId: string | null, source: UsageRecord['source'] = 'vision'): UsageRecord => ({
    id: `usg_tick${String(++n).padStart(7, '0')}`,
    project_id: P,
    at: clock.now().toISOString(),
    source,
    purpose: 'describe',
    model: 'test-vl',
    agent_id: null,
    job_id: jobId,
    session_id: null,
    persona_id: null,
    step_id: null,
    vision_endpoint_id: source === 'vision' ? 'vep_localgpu' : null,
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    image_count: 1,
    duration_ms: 1000,
    cost_usd: null,
  });
  const start = (count: number) =>
    ctl.runs.startRun(P, { fleet: [{ persona_id: 'per_explorer', count, mode: { kind: 'discovery', end: { kind: 'manual' } } }] });
  return { ctl, clock, usage, start };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('dispatch tick under load', () => {
  it('1,000 usage reports in one turn cost at most one dispatch pass', async () => {
    const { ctl, usage, start } = setup();
    const run = start(3);
    const job = ctl.store.jobsOfRun(run.id)[0]!;
    const tick = vi.spyOn(ctl.runs, 'tick');
    for (let i = 0; i < 1000; i++) ctl.usage.ingest([usage(job.id, i % 2 ? 'brain' : 'vision')]);
    expect(tick.mock.calls.length).toBeLessThanOrEqual(1);
    await sleep(400);
    expect(tick.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('a pass with no free slot costs the same at 100 and at 1,000 queued jobs', () => {
    const pass = (queued: number) => {
      const { ctl, start } = setup();
      start(queued);
      const { statements } = countSql(ctl.db, () => ctl.runs.tick());
      t.close();
      return statements;
    };
    const small = pass(100);
    const big = pass(1000);
    t = testControl();
    expect(big).toEqual(small);
    // The queue is not even read: nothing could start.
    expect(big.filter((s) => /FROM jobs WHERE (id = \?|status = 'queued')/.test(s))).toEqual([]);
  });

  it('the vision-call caps read only the usage rows added since the last pass', () => {
    const { ctl, usage, start } = setup();
    const run = start(2);
    const [a, b] = ctl.store.jobsOfRun(run.id);
    const many: UsageRecord[] = [];
    for (let i = 0; i < 2000; i++) many.push(usage(i % 2 ? a!.id : b!.id, i % 3 ? 'vision' : 'brain'));
    ctl.usage.ingest(many);
    ctl.runs.tick();
    ctl.usage.ingest([usage(a!.id), usage(null)]);
    const { rows, statements } = countSql(ctl.db, () => ctl.caps.evaluate());
    expect(rows).toBeLessThan(100);
    for (const sql of statements.filter((s) => s.includes('usage_records'))) {
      const plan = ctl.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(
        ...sql
          .split('?')
          .slice(1)
          .map(() => null),
      ) as { detail: string }[];
      const detail = plan.map((p) => p.detail).join('; ');
      expect(detail).not.toMatch(/SCAN u\b|SCAN usage_records/);
      // The pass over new rows walks the rowid range, not every vision row through an index.
      if (sql.includes('u.rowid > ?')) expect(detail).toMatch(/SEARCH u USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    }
    // Same numbers as counting from scratch.
    const state = ctl.caps.state();
    const visionOf = (jobs: string[]) => many.filter((r) => r.source === 'vision' && jobs.includes(r.job_id ?? '')).length;
    expect(state.runs.find((r) => r.run_id === run.id)!.vision_calls).toBe(visionOf([a!.id, b!.id]) + 1);
    expect(state.day.vision_calls).toBe(many.filter((r) => r.source === 'vision').length + 2);
  });
});
