// Run metrics in SQLite (spec §23): computed from raw rows with the shared computeRunMetrics, stored as the latest
// snapshot per run. Snapshots are taken every few minutes while a run is active and once at its end (final).
import { computeRunMetrics, type FindingStatus, type PickKind, type ReproAnalysis, type RunMetrics } from '@roverqa/shared';
import type { Db } from '../db/migrate.js';
import type { MapReads } from '../map/provider.js';
import type { RawStore } from '../store/raw.js';
import { all, json, one, type RowOf } from '../store/rows.js';
import type { Clock } from '../util/clock.js';

const ACTIVE = ['queued', 'running', 'paused', 'stopping'];

// The run's findings: reported in a session of one of the run's jobs.
const RUN_FINDINGS = `SELECT f.id FROM findings f JOIN sessions s ON s.id = f.reported_session_id JOIN jobs j ON j.id = s.job_id
  WHERE j.run_id = ?`;
// The run's own jobs plus the verification jobs of its findings (those carry finding_id and no run_id,
// and often finish after the run has ended).
const RUN_JOBS = `SELECT id FROM jobs WHERE run_id = ? OR finding_id IN (${RUN_FINDINGS})`;

export class RunMetricsStore {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly store: RawStore,
    /** The map: the project's screens (their areas, how many are known). */
    private readonly map: Pick<MapReads, 'screens'>,
  ) {}

  /** Compute from raw rows (no write). */
  compute(runId: string, final: boolean): RunMetrics {
    const run = this.store.run(runId);
    const steps = all<Pick<RowOf<'steps'>, 'tool' | 'result_status' | 'result_json' | 'screen_at_capture_json'>>(
      this.db,
      'SELECT tool, result_status, result_json, screen_at_capture_json FROM steps WHERE run_id = ?',
      runId,
    );
    const screens = this.map.screens(run.project_id);
    const areas = new Map(screens.map((s) => [s.id, s.identity_key.area]));
    const visited = new Set<string>();
    const area_steps = new Map<string, number>();
    const stepFacts = steps.map((s) => {
      const screenId = (JSON.parse(s.screen_at_capture_json) as { screen_id?: string | null }).screen_id ?? null;
      if (screenId) {
        visited.add(screenId);
        const area = areas.get(screenId);
        if (area) area_steps.set(area, (area_steps.get(area) ?? 0) + 1);
      }
      const result = JSON.parse(s.result_json) as {
        verification?: { verified?: boolean | null } | null;
        counters?: Record<string, number> | null;
      };
      return {
        tool: s.tool as string,
        verified: result.verification?.verified,
        failed: s.result_status === 'failed',
        counters: result.counters ?? null,
      };
    });
    const screens_known = screens.filter((s) => !s.seed_only).length;
    const picks = all<{ kind: PickKind; outcome: 'executed' | 'skipped' | null }>(
      this.db,
      'SELECT kind, outcome FROM picks WHERE run_id = ?',
      runId,
    );
    const findings = all<{ id: string; status: FindingStatus; duplicate_of: string | null; repro_analysis_json: string | null }>(
      this.db,
      `SELECT f.id, f.status, f.duplicate_of, f.repro_analysis_json FROM findings f
         JOIN sessions s ON s.id = f.reported_session_id JOIN jobs j ON j.id = s.job_id
        WHERE j.run_id = ?`,
      runId,
    );
    type UsageFact = Parameters<typeof computeRunMetrics>[0]['usage'][number];
    const usage = all<UsageFact>(
      this.db,
      `SELECT u.source, u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens, u.cost_usd
         FROM usage_records u WHERE u.job_id IN (${RUN_JOBS})`,
      runId,
      runId,
    );
    const computed = computeRunMetrics({
      run,
      now: this.clock.now().toISOString(),
      final,
      steps: stepFacts,
      screens_known,
      screens_visited: visited.size,
      area_steps,
      picks,
      findings: findings.map((f) => ({
        id: f.id,
        status: f.status,
        duplicate_of: f.duplicate_of,
        repro_analysis: f.repro_analysis_json ? (JSON.parse(f.repro_analysis_json) as ReproAnalysis) : null,
      })),
      usage,
    });
    // The assignments of the run, counted from the results as stored: the skips by the reason the agent gave.
    return { ...computed, assignments: this.store.assignments.counts({ run_id: runId }) };
  }

  /** Compute and store the latest snapshot. */
  snapshot(runId: string, final = false): RunMetrics {
    const mark = this.inputsMark(runId);
    const m = this.compute(runId, final);
    const run = this.store.run(runId);
    this.db
      .prepare(
        `INSERT INTO run_metrics (run_id, project_id, run_created_at, computed_at, final, metrics_json, inputs_mark)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET computed_at = excluded.computed_at, final = excluded.final,
           metrics_json = excluded.metrics_json, inputs_mark = excluded.inputs_mark`,
      )
      .run(runId, run.project_id, run.created_at, m.computed_at, final ? 1 : 0, json(m), mark);
    return m;
  }

  /** A mark of the inputs that change after the run's own steps: usage records of the run's jobs and of its
   *  findings' verification jobs, finding status changes, and verification jobs ending. Equal marks, same inputs. */
  inputsMark(runId: string): string {
    const r = one<{ usage: string; events: string; verification: string }>(
      this.db,
      `SELECT (SELECT COUNT(*) || '/' || IFNULL(MAX(u.at), '') FROM usage_records u WHERE u.job_id IN (${RUN_JOBS})) AS usage,
              (SELECT COUNT(*) || '/' || IFNULL(MAX(e.at), '') FROM finding_events e WHERE e.finding_id IN (${RUN_FINDINGS})) AS events,
              (SELECT COUNT(*) || '/' || IFNULL(MAX(j.ended_at), '') FROM jobs j
                WHERE j.ended_at IS NOT NULL AND j.finding_id IN (${RUN_FINDINGS})) AS verification`,
      runId,
      runId,
      runId,
      runId,
    );
    return `${r?.usage}|${r?.events}|${r?.verification}`;
  }

  /** The stored snapshot; computed and stored now when there is none, when the run is active and it is stale, or
   *  when it is final but its inputs changed since (verification work that finished after the run ended). */
  get(runId: string, maxAgeMs = 60_000): RunMetrics {
    const r = one<Pick<RowOf<'run_metrics'>, 'computed_at' | 'final' | 'metrics_json' | 'inputs_mark'>>(
      this.db,
      'SELECT computed_at, final, metrics_json, inputs_mark FROM run_metrics WHERE run_id = ?',
      runId,
    );
    if (r?.final === 1) return r.inputs_mark === this.inputsMark(runId) ? JSON.parse(r.metrics_json) : this.snapshot(runId, true);
    if (r && this.clock.now().getTime() - Date.parse(r.computed_at) < maxAgeMs) return JSON.parse(r.metrics_json);
    const run = this.store.run(runId);
    return this.snapshot(runId, !ACTIVE.includes(run.status));
  }

  /** Snapshot every active run whose snapshot is older than `everyMs` (called on a timer). */
  snapshotActive(everyMs = 3 * 60_000): number {
    const cutoff = this.clock.now().getTime() - everyMs;
    const rows = all<{ id: string; computed_at: string | null }>(
      this.db,
      `SELECT r.id, m.computed_at FROM runs r LEFT JOIN run_metrics m ON m.run_id = r.id WHERE r.status IN (${ACTIVE.map(() => '?').join(',')})`,
      ...ACTIVE,
    );
    let n = 0;
    for (const r of rows) {
      if (r.computed_at && Date.parse(r.computed_at) > cutoff) continue;
      this.snapshot(r.id);
      n++;
    }
    return n;
  }
}
