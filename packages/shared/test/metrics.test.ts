import { describe, expect, it } from 'vitest';
import { computeRunMetrics, ProjectPatch, RunMetrics, severityFromLegacy } from '../src/index.js';

describe('run metrics', () => {
  it('computes rates, shares and finding counts from raw facts', () => {
    const m = computeRunMetrics({
      run: {
        id: 'run_aaaa1',
        project_id: 'prj_aaaa1',
        created_at: '2026-11-24T10:00:00.000Z',
        started_at: '2026-11-24T10:00:00.000Z',
        ended_at: null,
      },
      now: '2026-11-24T10:30:00.000Z',
      final: false,
      steps: [
        { tool: 'act', verified: true, failed: false },
        { tool: 'act', verified: false, failed: false },
        { tool: 'act', verified: null, failed: true },
        { tool: 'act', verified: undefined, failed: false },
        { tool: 'look', verified: undefined, failed: false },
      ],
      screens_known: 10,
      screens_visited: 4,
      area_steps: new Map([
        ['tasks', 3],
        ['settings', 1],
      ]),
      picks: [{ kind: 'shortlist' }, { kind: 'override' }, { kind: 'shortlist' }, { kind: 'random' }],
      findings: [
        { status: 'rejected_at_gate', duplicate_of: null },
        { status: 'filed', duplicate_of: null },
        { status: 'flaky', duplicate_of: null },
        { status: 'duplicate', duplicate_of: 'fnd_aaaa1' },
      ],
      usage: [
        { source: 'brain', input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.5 },
        { source: 'vision', input_tokens: 50, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null },
        { source: 'vision', input_tokens: 50, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null },
      ],
    });
    expect(RunMetrics.parse(m)).toEqual(m);
    expect(m.duration_ms).toBe(1_800_000);
    expect(m.steps_per_hour).toBe(10);
    expect(m.coverage.ratio).toBe(0.4);
    expect(m.area_shares[0]).toEqual({ area: 'tasks', steps: 3, share: 0.75 });
    expect(m.acts).toEqual({ total: 4, verified: 1, failed: 2, unknown: 1, success_ratio: 0.25 });
    expect(m.picks).toEqual({ shortlist: 2, random: 1, override: 1, free: 0, override_ratio: 0.25 });
    expect(m.findings).toMatchObject({ reported: 4, suspects: 3, rejected_at_gate: 1, confirmed: 1, filed: 1, flaky: 1, duplicates: 1 });
    expect(m.vision_calls).toBe(2);
    expect(m.brain).toMatchObject({ calls: 1, input_tokens: 100, cost_usd: 0.5 });
    expect(m.vision.cost_usd).toBeNull();
  });
});

describe('severity and project patch', () => {
  it('maps the W1 scale to S1-S4', () => {
    expect(['P0', 'P1', 'P2', 'P3', 'S2', 'X'].map(severityFromLegacy)).toEqual(['S1', 'S2', 'S3', 'S4', 'S2', null]);
  });

  it('a project patch keeps omitted fields omitted (no defaults)', () => {
    expect(ProjectPatch.parse({})).toEqual({});
    expect(ProjectPatch.parse({ github: { auto_file: true } })).toEqual({ github: { auto_file: true } });
    expect(ProjectPatch.parse({ target: { reset_url: null } })).toEqual({ target: { reset_url: null } });
    expect(ProjectPatch.parse({ github: null })).toEqual({ github: null });
    expect(() => ProjectPatch.parse({ github: { repo: 'not a repo' } })).toThrow();
  });
});
