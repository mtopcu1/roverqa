// Run metrics (spec §23) from GET /projects/{id}/run-metrics: a small comparison table (Runs page) and a per-run
// Claude usage chart (Usage page).
import type { Run, RunMetrics } from '@roverqa/shared';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { runNumber } from '../data/derive.js';
import { fmtTokens, fmtUsd } from '../data/format.js';
import { useQ } from '../data/hooks.js';
import { AXIS, LEGEND, TIP } from '../pages/Usage.js';
import { Card, Empty, ErrorNote } from './ui.js';

const pct = (x: number) => `${Math.round(x * 100)}%`;

export function useRunMetrics(projectId: string | null, limit = 10) {
  return useQ('listRunMetrics', projectId ? { params: { project_id: projectId }, query: { limit } } : null, { refetchInterval: 60_000 });
}

export function RunMetricsTable({
  projectId,
  runs,
  runsTotal,
}: {
  projectId: string | null;
  runs: readonly Run[];
  runsTotal: number | undefined;
}) {
  const q = useRunMetrics(projectId);
  const items = q.data?.items ?? [];
  return (
    <Card title="Run metrics" testId="run-metrics" style={{ marginTop: 16 }}>
      <ErrorNote error={q.error} />
      {items.length ? (
        <table className="table">
          <thead>
            <tr>
              <th>Run</th>
              <th title="Screens visited / known">Coverage</th>
              <th>Steps/h</th>
              <th title="Acts verified / acts">Act success</th>
              <th>Act failed</th>
              <th title="Brain overrides of the shortlist">Overrides</th>
              <th title="Suspects · rejected at gate · confirmed · flaky · not reproduced">Findings</th>
              <th>Vision calls</th>
              <th>Claude</th>
              <th>Top area</th>
            </tr>
          </thead>
          <tbody>
            {items.map((m) => (
              <MetricsRow key={m.run_id} m={m} runs={runs} runsTotal={runsTotal} />
            ))}
          </tbody>
        </table>
      ) : (
        <Empty>No metrics yet. They are written every few minutes while a run is active.</Empty>
      )}
    </Card>
  );
}

function MetricsRow({ m, runs, runsTotal }: { m: RunMetrics; runs: readonly Run[]; runsTotal: number | undefined }) {
  const f = m.findings;
  const top = m.area_shares[0];
  const n = runs.some((r) => r.id === m.run_id) ? `#${runNumber({ id: m.run_id }, runs, runsTotal)}` : m.run_id;
  return (
    <tr>
      <td>
        {n} {!m.final && <span className="muted">live</span>}
      </td>
      <td>
        {pct(m.coverage.ratio)} <span className="muted">{`${m.coverage.screens_visited}/${m.coverage.screens_known}`}</span>
      </td>
      <td>{Math.round(m.steps_per_hour)}</td>
      <td>{pct(m.acts.success_ratio)}</td>
      <td>{m.acts.failed}</td>
      <td>
        {pct(m.picks.override_ratio)}{' '}
        <span className="muted">{`${m.picks.override}/${m.picks.shortlist + m.picks.random + m.picks.override + m.picks.free}`}</span>
      </td>
      <td className="secondary">{`${f.suspects} · ${f.rejected_at_gate} · ${f.confirmed} · ${f.flaky} · ${f.not_reproduced}`}</td>
      <td>{m.vision_calls}</td>
      <td className="secondary">
        {fmtTokens(m.brain.input_tokens + m.brain.output_tokens)}
        {m.brain.cost_usd != null ? ` · ${fmtUsd(m.brain.cost_usd)}` : ''}
      </td>
      <td className="secondary">{top ? `${top.area} ${pct(top.share)}` : '—'}</td>
    </tr>
  );
}

/** Claude (brain) and vision tokens per run, oldest left. */
export function RunUsageChart({
  projectId,
  runs,
  runsTotal,
}: {
  projectId: string | null;
  runs: readonly Run[];
  runsTotal: number | undefined;
}) {
  const q = useRunMetrics(projectId);
  const data = [...(q.data?.items ?? [])].reverse().map((m) => ({
    name: runs.some((r) => r.id === m.run_id) ? `#${runNumber({ id: m.run_id }, runs, runsTotal)}` : m.run_id,
    brain: m.brain.input_tokens + m.brain.output_tokens,
    vision: m.vision.input_tokens + m.vision.output_tokens,
  }));
  return (
    <Card title="Usage per run" testId="chart-run-usage">
      {data.length ? (
        <div className="chart-box">
          <ResponsiveContainer>
            <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -8 }}>
              <CartesianGrid stroke="var(--border-default)" strokeDasharray="2 4" vertical={false} />
              <XAxis dataKey="name" {...AXIS} />
              <YAxis tickFormatter={(v) => fmtTokens(v)} {...AXIS} />
              <Tooltip {...TIP} formatter={(v) => fmtTokens(Number(v))} />
              <Legend {...LEGEND} iconType="square" />
              <Bar
                name="Claude"
                dataKey="brain"
                stackId="t"
                fill="var(--accent-default)"
                isAnimationActive={false}
                stroke="var(--bg-surface)"
                strokeWidth={2}
              />
              <Bar
                name="Vision"
                dataKey="vision"
                stackId="t"
                fill="var(--status-info)"
                radius={[4, 4, 0, 0]}
                isAnimationActive={false}
                stroke="var(--bg-surface)"
                strokeWidth={2}
              />
            </BarChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <Empty>No runs yet.</Empty>
      )}
    </Card>
  );
}
