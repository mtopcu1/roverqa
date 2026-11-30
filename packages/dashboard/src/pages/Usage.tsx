import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { RunUsageChart } from '../components/RunMetrics.js';
import { Card, Empty, PageHead, QueryState } from '../components/ui.js';
import { fmtDateTime, fmtTokens, fmtUsd } from '../data/format.js';
import { useNow, useProjectId, useQ } from '../data/hooks.js';

// Two-series charts use accent + info (validated: CVD ΔE 18, normal ΔE 21 on the surface colour). Text stays in ink.
const C1 = 'var(--accent-default)';
const C2 = 'var(--status-info)';
export const AXIS = { stroke: 'var(--text-muted)', fontSize: 11, tickLine: false, axisLine: false } as const;
const GRID = <CartesianGrid stroke="var(--border-default)" strokeDasharray="2 4" vertical={false} />;
export const TIP = {
  contentStyle: {
    background: 'var(--bg-raised)',
    border: '1px solid var(--border-strong)',
    borderRadius: 6,
    fontSize: 12,
    color: 'var(--text-primary)',
  },
  labelStyle: { color: 'var(--text-secondary)' },
  itemStyle: { color: 'var(--text-primary)' },
  cursor: { stroke: 'var(--border-strong)', fill: 'var(--bg-hover)' },
} as const;
export const LEGEND = {
  wrapperStyle: { fontSize: 12 },
  iconType: 'plainline' as const,
  iconSize: 14,
  formatter: (v: string) => <span style={{ color: 'var(--text-secondary)' }}>{v}</span>,
};

const RANGES = [
  { key: '24h', label: '24 h', ms: 86_400_000, bucket: 'hour' },
  { key: '7d', label: '7 days', ms: 7 * 86_400_000, bucket: 'day' },
  { key: '30d', label: '30 days', ms: 30 * 86_400_000, bucket: 'day' },
] as const;

const HOUR = 3_600_000;
const tickTime = (bucket: 'hour' | 'day') => (t: number) => {
  const d = new Date(t);
  return bucket === 'hour'
    ? `${String(d.getHours()).padStart(2, '0')}:00`
    : `${d.getDate()} ${d.toLocaleString('en-GB', { month: 'short' })}`;
};

/** The persona chart: one horizontal bar group per persona. */
const PERSONA_BARS = { layout: 'vertical', barCategoryGap: '30%', margin: { top: 8, right: 16, bottom: 0, left: 8 }, barGap: 2 } as const;

export function Usage() {
  const projectId = useProjectId();
  const runList = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const now = useNow(60_000);
  const [range, setRange] = useState<(typeof RANGES)[number]['key']>('7d');
  const r = RANGES.find((x) => x.key === range)!;
  const to = Math.ceil(now / HOUR) * HOUR;
  const from = to - r.ms;
  const summary = useQ(
    'getUsageSummary',
    projectId
      ? { query: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucket: r.bucket, project_id: projectId } }
      : null,
  );
  const settings = useQ('getSettings', {});
  const cap = settings.data?.usage_caps.pause_fleet_seven_day_pct ?? 60;
  const s = summary.data;

  const account = (s?.account ?? []).map((a) => ({ t: Date.parse(a.at), week: a.seven_day_pct, five: a.five_hour_pct }));
  const hasFive = account.some((a) => a.five != null);
  const buckets = (s?.buckets ?? []).map((b) => ({
    t: Date.parse(b.start),
    brain: b.brain_input_tokens + b.brain_output_tokens,
    cost: b.cost_usd,
    steps: b.steps,
  }));
  const roverTokens = buckets.reduce((n, b) => n + b.brain, 0);
  const cost = buckets.reduce((n, b) => n + b.cost, 0);

  // Burn: measured 7-day % plus a dashed projection from the last sample to the cap.
  const last = account.filter((a) => a.week != null).at(-1);
  const capAt = s?.forecast.seven_day_cap_reached_at ? Date.parse(s.forecast.seven_day_cap_reached_at) : null;
  const burn = account.map((a) => ({ t: a.t, week: a.week, forecast: null as number | null }));
  if (last && capAt) burn.push({ t: last.t, week: null, forecast: last.week }, { t: capAt, week: null, forecast: cap });
  const persona = (s?.per_persona ?? []).map((p) => ({ name: p.name, brain: p.brain_tokens, vision: p.vision_tokens, cost: p.cost_usd }));

  return (
    <>
      <PageHead
        title="Usage"
        sub="Claude account limits, Rover's share, and what each persona and finding costs"
        actions={
          <div className="chips">
            {RANGES.map((x) => (
              <button type="button" key={x.key} className={`chip ${range === x.key ? 'active' : ''}`} onClick={() => setRange(x.key)}>
                {x.label}
              </button>
            ))}
          </div>
        }
      />
      <QueryState q={summary} what="usage">
        <div className="two-col" style={{ marginBottom: 16 }}>
          <Card title="Account usage · weekly and 5-hour window" testId="chart-account">
            {account.length ? (
              <div className="chart-box">
                <ResponsiveContainer>
                  <LineChart data={account} margin={{ top: 8, right: 8, bottom: 0, left: -16 }} title="Account usage">
                    {GRID}
                    <XAxis dataKey="t" type="number" scale="time" domain={[from, to]} tickFormatter={tickTime(r.bucket)} {...AXIS} />
                    <YAxis domain={[0, 100]} unit="%" {...AXIS} />
                    <Tooltip {...TIP} labelFormatter={(t) => fmtDateTime(new Date(Number(t)).toISOString())} formatter={(v) => `${v}%`} />
                    <Legend {...LEGEND} />
                    <Line name="7-day" dataKey="week" stroke={C1} strokeWidth={2} dot={{ r: 3 }} connectNulls isAnimationActive={false} />
                    {hasFive && (
                      <Line
                        name="5-hour"
                        dataKey="five"
                        stroke={C2}
                        strokeWidth={2}
                        dot={{ r: 3 }}
                        connectNulls
                        isAnimationActive={false}
                      />
                    )}
                  </LineChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <Empty>No account samples in this range.</Empty>
            )}
            <div className="meta">
              Includes your other Claude use.{!hasFive && account.length ? ' This account reports no 5-hour window.' : ''}
            </div>
          </Card>
          <Card
            title="Rover's share · brain tokens"
            right={
              <span className="meta">
                {fmtTokens(roverTokens)} tokens · {fmtUsd(cost)} list price
              </span>
            }
            testId="chart-share"
          >
            <div className="chart-box">
              <ResponsiveContainer>
                <BarChart data={buckets} margin={{ top: 8, right: 8, bottom: 0, left: -8 }} title="Rover's share of brain tokens">
                  {GRID}
                  <XAxis dataKey="t" type="number" scale="time" domain={[from, to]} tickFormatter={tickTime(r.bucket)} {...AXIS} />
                  <YAxis tickFormatter={(v) => fmtTokens(v)} {...AXIS} />
                  <Tooltip
                    {...TIP}
                    labelFormatter={(t) => fmtDateTime(new Date(Number(t)).toISOString())}
                    formatter={(v) => fmtTokens(Number(v))}
                  />
                  <Bar name="Brain tokens" dataKey="brain" fill={C1} radius={[4, 4, 0, 0]} maxBarSize={18} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
            <ShareNote from={from} to={to} bucket={r.bucket} />
          </Card>
        </div>
        <div className="two-col" style={{ marginBottom: 16 }}>
          <Card
            title="Burn rate · 7-day window"
            right={
              <span className="meta">
                {s?.forecast.seven_day_pct_per_hour != null ? `${s.forecast.seven_day_pct_per_hour.toFixed(2)} %/h` : 'no trend yet'}
                {capAt ? ` · reaches ${cap}% ${fmtDateTime(new Date(capAt).toISOString())}` : ''}
              </span>
            }
            testId="chart-burn"
          >
            {burn.length ? (
              <div className="chart-box">
                <ResponsiveContainer>
                  <LineChart data={burn} margin={{ top: 8, right: 8, bottom: 0, left: -16 }} title="Burn rate, 7-day window">
                    {GRID}
                    <XAxis
                      dataKey="t"
                      type="number"
                      scale="time"
                      domain={['dataMin', 'dataMax']}
                      tickFormatter={tickTime('day')}
                      {...AXIS}
                    />
                    <YAxis domain={[0, 100]} unit="%" {...AXIS} />
                    <Tooltip
                      {...TIP}
                      labelFormatter={(t) => fmtDateTime(new Date(Number(t)).toISOString())}
                      formatter={(v) => `${Math.round(Number(v))}%`}
                    />
                    <Legend {...LEGEND} />
                    <ReferenceLine
                      y={cap}
                      stroke="var(--status-warn)"
                      strokeDasharray="4 4"
                      label={{ value: `fleet pauses at ${cap}%`, fill: 'var(--text-secondary)', fontSize: 11, position: 'insideTopLeft' }}
                    />
                    <Line
                      name="7-day measured"
                      dataKey="week"
                      stroke={C1}
                      strokeWidth={2}
                      dot={{ r: 3 }}
                      connectNulls
                      isAnimationActive={false}
                    />
                    <Line
                      name="Forecast"
                      dataKey="forecast"
                      stroke={C1}
                      strokeOpacity={0.6}
                      strokeDasharray="5 4"
                      strokeWidth={2}
                      dot={false}
                      connectNulls
                      isAnimationActive={false}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <Empty>No account samples yet.</Empty>
            )}
          </Card>
          <Card title="Usage per persona" testId="chart-persona">
            {persona.length ? (
              <div className="chart-box">
                <ResponsiveContainer>
                  <BarChart data={persona} {...PERSONA_BARS} title="Usage per persona">
                    <CartesianGrid stroke="var(--border-default)" strokeDasharray="2 4" horizontal={false} />
                    <XAxis type="number" tickFormatter={(v) => fmtTokens(v)} {...AXIS} />
                    <YAxis type="category" dataKey="name" width={150} {...AXIS} stroke="var(--text-secondary)" />
                    <Tooltip {...TIP} formatter={(v) => fmtTokens(Number(v))} />
                    <Legend {...LEGEND} iconType="square" />
                    <Bar
                      name="Brain"
                      dataKey="brain"
                      stackId="t"
                      fill={C1}
                      isAnimationActive={false}
                      stroke="var(--bg-surface)"
                      strokeWidth={2}
                    />
                    <Bar
                      name="Vision"
                      dataKey="vision"
                      stackId="t"
                      fill={C2}
                      radius={[0, 4, 4, 0]}
                      isAnimationActive={false}
                      stroke="var(--bg-surface)"
                      strokeWidth={2}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            ) : (
              <Empty>No usage in this range.</Empty>
            )}
          </Card>
        </div>
        <div className="two-col" style={{ marginBottom: 16 }}>
          <RunUsageChart projectId={projectId} runs={runList.data?.items ?? []} runsTotal={runList.data?.page.total} />
          <Card title="Tokens per confirmed finding" testId="chart-per-finding">
            <div style={{ fontSize: 30, fontWeight: 600, margin: '4px 0 6px' }}>
              {s?.tokens_per_confirmed_finding != null ? fmtTokens(s.tokens_per_confirmed_finding) : '—'}
            </div>
            <div className="meta">
              {s?.tokens_per_confirmed_finding != null
                ? 'Brain + vision tokens in this range, divided by confirmed or filed findings.'
                : 'No finding is confirmed yet.'}
            </div>
          </Card>
        </div>
      </QueryState>
    </>
  );
}

/**
 * Under Rover's share: where the numbers come from, and the paid calls control's health checks made (the vision chat
 * and locate probes). Control records those with no project, so they come from the summary over all projects.
 */
function ShareNote({ from, to, bucket }: { from: number; to: number; bucket: 'hour' | 'day' }) {
  const all = useQ('getUsageSummary', { query: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), bucket } });
  const calls = all.data?.buckets.reduce((n, b) => n + b.health_calls, 0);
  return (
    <div className="meta">
      Rover's own calls, from per-call token records.
      {calls != null && (
        <span data-testid="usage-health-calls">
          {' '}
          Health checks: {calls ? `${calls} paid call${calls === 1 ? '' : 's'}` : 'no paid calls'} in this range, all projects.
        </span>
      )}
    </div>
  );
}
