// Run metrics (spec §23): one pure function so control (stored snapshots) and the dashboard's fixture mode compute
// the same numbers from the same raw facts.
import type { FindingStatus, ReproAnalysis } from './model/findings.js';
import type { PickKind, Run, RunMetrics, RunReproLayers } from './model/runs.js';
import type { UsageRecord } from './model/usage.js';
import { reproLayerState } from './repro-analysis.js';

export interface RunMetricsInput {
  run: Pick<Run, 'id' | 'project_id' | 'created_at' | 'started_at' | 'ended_at'>;
  /** ISO time the snapshot is taken (ignored for the duration once the run has ended). */
  now: string;
  final: boolean;
  /** The run's steps: tool and, for acts, the act-outcome check. */
  steps: readonly {
    tool: string;
    verified: boolean | null | undefined;
    failed: boolean;
    /** The step's agent counters (`Step.result.counters`), if any. */
    counters?: Readonly<Record<string, number>> | null | undefined;
  }[];
  screens_known: number;
  screens_visited: number;
  /** Steps per area. */
  area_steps: ReadonlyMap<string, number>;
  picks: readonly { kind: PickKind; outcome: 'executed' | 'skipped' | null }[];
  /** Findings reported in the run, with their current status. */
  findings: readonly {
    /** Needed for the per-finding repro-layer rows; findings without an id are left out of them. */
    id?: string;
    status: FindingStatus;
    duplicate_of: string | null;
    repro_analysis?: ReproAnalysis | null | undefined;
  }[];
  usage: readonly Pick<
    UsageRecord,
    'source' | 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens' | 'cost_usd'
  >[];
}

const PICK_KINDS: readonly PickKind[] = ['assigned', 'random', 'free'];

function usageOf(records: RunMetricsInput['usage']): RunMetrics['brain'] {
  const costs = records.map((r) => r.cost_usd).filter((c): c is number => c !== null);
  return {
    calls: records.length,
    input_tokens: records.reduce((s, r) => s + r.input_tokens, 0),
    output_tokens: records.reduce((s, r) => s + r.output_tokens, 0),
    cache_read_tokens: records.reduce((s, r) => s + r.cache_read_tokens, 0),
    cache_write_tokens: records.reduce((s, r) => s + r.cache_write_tokens, 0),
    cost_usd: costs.length ? Math.round(costs.reduce((a, b) => a + b, 0) * 1e6) / 1e6 : null,
  };
}

/** Sum the steps' agent counters by name, names sorted (stable JSON). */
export function sumAgentCounters(steps: RunMetricsInput['steps']): Record<string, number> {
  const sums = new Map<string, number>();
  for (const s of steps) {
    for (const [k, v] of Object.entries(s.counters ?? {})) {
      if (Number.isFinite(v) && v > 0) sums.set(k, (sums.get(k) ?? 0) + v);
    }
  }
  return Object.fromEntries([...sums.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** Repro cause analysis summary over the run's findings (docs/findings.md#shortest-repro-path). */
export function reproLayerMetrics(findings: RunMetricsInput['findings']): RunReproLayers {
  const withA = findings.filter((f) => f.repro_analysis);
  const done = withA.filter((f) => f.repro_analysis!.status === 'done' && f.repro_analysis!.layer);
  const layer = (l: string) => done.filter((f) => f.repro_analysis!.layer === l).length;
  const avg = (k: 'steps_before' | 'steps_after') =>
    done.length ? round1(done.reduce((s, f) => s + f.repro_analysis!.metrics[k], 0) / done.length) : 0;
  return {
    analysed: done.length,
    pending: withA.filter((f) => f.repro_analysis!.status === 'queued' || f.repro_analysis!.status === 'running').length,
    not_analysed: findings.filter((f) => reproLayerState(f) === 'not_analysed').length,
    direct: layer('direct'),
    recorded: layer('recorded'),
    inferred: layer('inferred'),
    unexplained: layer('unexplained'),
    flaky: done.filter((f) => f.repro_analysis!.flaky).length,
    replays: withA.reduce((s, f) => s + f.repro_analysis!.metrics.replays, 0),
    avg_steps_before: avg('steps_before'),
    avg_steps_after: avg('steps_after'),
    findings: withA.flatMap((f) =>
      f.id
        ? [
            {
              finding_id: f.id,
              layer: f.repro_analysis!.layer,
              replays: f.repro_analysis!.metrics.replays,
              steps_before: f.repro_analysis!.metrics.steps_before,
              steps_after: f.repro_analysis!.metrics.steps_after,
            },
          ]
        : [],
    ),
  };
}

export function computeRunMetrics(i: RunMetricsInput): RunMetrics {
  const start = Date.parse(i.run.started_at ?? i.run.created_at);
  const end = i.run.ended_at ? Date.parse(i.run.ended_at) : Date.parse(i.now);
  const duration_ms = Math.max(0, end - start);
  const steps = i.steps.length;

  const totalAreaSteps = [...i.area_steps.values()].reduce((a, b) => a + b, 0);
  const area_shares = [...i.area_steps.entries()]
    .map(([area, n]) => ({ area, steps: n, share: totalAreaSteps > 0 ? n / totalAreaSteps : 0 }))
    .sort((a, b) => b.steps - a.steps || a.area.localeCompare(b.area));

  const acts = i.steps.filter((s) => s.tool === 'act');
  const verified = acts.filter((s) => s.verified === true).length;
  const failed = acts.filter((s) => s.verified === false || ((s.verified === null || s.verified === undefined) && s.failed)).length;

  const pickCount = (k: PickKind) => i.picks.filter((p) => p.kind === k).length;
  const picks = Object.fromEntries(PICK_KINDS.map((k) => [k, pickCount(k)])) as Record<PickKind, number>;

  const f = i.findings;
  const has = (...st: FindingStatus[]) => f.filter((x) => st.includes(x.status)).length;

  return {
    run_id: i.run.id,
    project_id: i.run.project_id,
    computed_at: i.now,
    final: i.final,
    duration_ms,
    steps,
    steps_per_hour: duration_ms > 0 ? Math.round((steps / (duration_ms / 3_600_000)) * 10) / 10 : 0,
    coverage: {
      screens_known: i.screens_known,
      screens_visited: i.screens_visited,
      ratio: i.screens_known > 0 ? Math.min(1, i.screens_visited / i.screens_known) : 0,
    },
    area_shares,
    acts: {
      total: acts.length,
      verified,
      failed,
      unknown: acts.length - verified - failed,
      success_ratio: acts.length > 0 ? verified / acts.length : 0,
    },
    picks: {
      ...picks,
      executed: i.picks.filter((p) => p.outcome === 'executed').length,
      skipped: i.picks.filter((p) => p.outcome === 'skipped').length,
      follow_rate:
        picks.assigned + picks.random > 0 ? i.picks.filter((p) => p.outcome === 'executed').length / (picks.assigned + picks.random) : 0,
    },
    findings: {
      reported: f.length,
      suspects: f.length - has('rejected_at_gate'),
      rejected_at_gate: has('rejected_at_gate'),
      confirmed: has('confirmed', 'filed', 'finished'),
      filed: has('filed', 'finished'),
      flaky: has('flaky'),
      not_reproduced: has('not_reproduced', 'unconfirmed'),
      duplicates: f.filter((x) => x.status === 'duplicate' || x.duplicate_of !== null).length,
      known_limits: has('known_limit'),
    },
    vision_calls: i.usage.filter((u) => u.source === 'vision').length,
    brain: usageOf(i.usage.filter((u) => u.source === 'brain')),
    vision: usageOf(i.usage.filter((u) => u.source === 'vision')),
    agent_counters: sumAgentCounters(i.steps),
    repro_layers: reproLayerMetrics(i.findings),
  };
}
