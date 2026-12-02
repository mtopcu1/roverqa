import type { Agent, FindingSummary, Persona, Step } from '@roverqa/shared';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { EngineCostCard } from '../components/EngineCostCard.js';
import { RunHold } from '../components/RunHold.js';
import { Badge, Card, ErrorNote, Kpi, OfflineToggle, PageHead, QueryState, RowLink, Table } from '../components/ui.js';
import {
  agentBadge,
  coverageByArea,
  FINDING_UI,
  isLiveAgent,
  modeLabel,
  openFindingsSummary,
  personaName,
  plannedEnd,
  runKindLabel,
  splitAgents,
  stepsPerHour,
} from '../data/derive.js';
import { fmtSpan, relTime } from '../data/format.js';
import { type AgentContext, useAgentSessions, useM, useNow, useProjectId, useQ } from '../data/hooks.js';
import { pageCount, runTag } from '../data/run-number.js';
import { useCurrentRun } from '../data/useRun.js';

const HOUR = 3_600_000;

export function Overview() {
  const projectId = useProjectId();
  const now = useNow(5000);
  const { runs, runsTotal, current, steps, detail, query: runsQ } = useCurrentRun();
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  // The Findings page's query: both pages count the same list.
  const findings = useQ('listFindings', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const hourStart = Math.floor(now / HOUR) * HOUR;
  const usage = useQ(
    'getUsageSummary',
    projectId
      ? { query: { from: new Date(hourStart - 7 * 24 * HOUR).toISOString(), to: new Date(hourStart + HOUR).toISOString(), bucket: 'day' } }
      : null,
  );
  const { rows, agents, query: agentsQ } = useAgentSessions();
  // Only recent agents get a row; older offline and finished single-use ones sit behind "+N offline", out of the total.
  const [showOffline, setShowOffline] = useState(false);
  const { shown, offline } = splitAgents(agents, now);
  const listed = showOffline ? [...shown, ...offline] : shown;
  const stopRun = useM('stopRun');

  const personas = project.data?.personas ?? [];
  const screens = map.data?.screens ?? [];
  const allFindings = findings.data?.items ?? [];
  const openSummary = openFindingsSummary(allFindings);
  const running = agents.filter((a) => a.status === 'busy');
  const stepsHour = steps.filter((s) => Date.parse(s.started_at) >= now - HOUR).length;
  const newScreens = current?.started_at ? screens.filter((s) => s.first_seen_at && s.first_seen_at >= current.started_at!).length : 0;
  const visited = new Set(steps.map((s) => s.screen_at_capture.screen_id).filter((x): x is string => !!x));
  const coverage = coverageByArea(screens, visited);
  const lastLimit = usage.data?.account.filter((a) => a.seven_day_pct != null).at(-1);
  const end = current ? plannedEnd(current) : null;
  const runPersonas = new Set(current?.fleet.map((f) => f.persona_id));
  const claims = map.data?.active_claims ?? [];

  const sub = current ? (
    <>
      {runKindLabel(current)} {runTag(current, runs, runsTotal)} · {current.status === 'running' ? 'started' : current.status}{' '}
      {relTime(current.started_at ?? current.created_at, now)}
      {current.status === 'running' && end && (end > now ? ` · ends in ${fmtSpan(end - now)}` : ' · ending')}
    </>
  ) : runsQ.data ? (
    'No run yet'
  ) : null;

  return (
    <>
      <PageHead
        title="Overview"
        sub={sub}
        actions={
          // New runs start from the sidebar's Launch button; this page only stops the current one, while it runs.
          (current?.status === 'running' || current?.status === 'paused') && (
            <button
              type="button"
              className="btn"
              disabled={stopRun.isPending}
              onClick={() => stopRun.mutate({ params: { run_id: current.id }, body: { reason: 'manual stop' } })}
            >
              Stop run
            </button>
          )
        }
      />
      <ErrorNote error={stopRun.error} />
      <RunHold run={current} />
      <QueryState q={[runsQ, agentsQ, findings, map, project]} what="the overview">
        <div className="kpis">
          <Kpi
            label="Agents running"
            tone="accent"
            value={`${running.length} / ${shown.length}`}
            note={`${runPersonas.size} persona${runPersonas.size === 1 ? '' : 's'}`}
          />
          <Kpi
            label="Steps this hour"
            value={stepsHour}
            note={running.length ? `~${Math.round(stepsHour / running.length)} per agent` : 'no agent running'}
          />
          <Kpi label="Screens known" tone="info" value={screens.length} note={`+${newScreens} new this run`} />
          <Kpi
            label="Open findings"
            tone="warn"
            value={pageCount(openSummary.open, findings.data)}
            note={`${openSummary.confirmed} confirmed · ${openSummary.suspect} suspect`}
          />
          <Kpi label="Claude usage" value={lastLimit ? `${lastLimit.seven_day_pct}%` : '—'} note="of weekly limit" />
        </div>

        <div className="overview-grid">
          <div className="overview-left">
            <Card title="Agents" testId="agents-table">
              <Table>
                <thead>
                  <tr>
                    <th style={{ width: '14%' }}>Agent</th>
                    <th style={{ width: '22%' }}>Persona</th>
                    <th style={{ width: '18%' }}>Mode</th>
                    <th>Now on</th>
                    <th style={{ width: 70 }}>Steps/h</th>
                    <th style={{ width: 90 }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {listed.map((a) => {
                    const ctx = rows.find((r) => r.agentId === a.id);
                    const agentSteps = steps.filter((s) => s.session_id === ctx?.session?.id);
                    return <AgentRow key={a.id} agent={a} ctx={ctx} steps={agentSteps} personas={personas} now={now} />;
                  })}
                  {!agents.length && (
                    <tr>
                      <td colSpan={6} className="muted">
                        No agent has connected yet. See Setup.
                      </td>
                    </tr>
                  )}
                  {agents.length > 0 && !shown.length && !showOffline && (
                    <tr>
                      <td colSpan={6} className="muted">
                        No agent online right now.
                      </td>
                    </tr>
                  )}
                  {offline.length > 0 && (
                    <tr className="offline-toggle-row">
                      <td colSpan={6}>
                        <OfflineToggle count={offline.length} open={showOffline} onToggle={() => setShowOffline((v) => !v)} />
                      </td>
                    </tr>
                  )}
                </tbody>
              </Table>
            </Card>

            <Card
              title={`Coverage by area · ${detail?.run.status === 'running' ? 'this run' : 'latest run'}`}
              style={{ flex: 1 }}
              testId="coverage"
            >
              {coverage.map((c) => {
                const gap = c.visited === 0;
                const claim = claims.find((cl) => cl.area.toLowerCase() === c.area.toLowerCase());
                const claimer = claim ? agents.find((a) => a.id === claim.agent_id)?.name : null;
                return (
                  <div className="coverage-row" key={c.area}>
                    <span>{c.area}</span>
                    <div className={`bar ${gap ? 'warn' : ''}`}>
                      <span style={{ width: `${gap ? 10 : Math.round((c.visited / c.total) * 100)}%` }} />
                    </div>
                    <span className={gap ? 'c-warn' : 'secondary'} style={{ fontSize: 12 }}>
                      {c.visited}/{c.total} screens{gap ? ' · not reached yet' : ''}
                      {claimer ? ` · ${claimer} here` : ''}
                    </span>
                  </div>
                );
              })}
              {!coverage.length && <div className="muted">No screens known yet.</div>}
            </Card>
          </div>

          <OverviewSide findings={allFindings} now={now} />
        </div>
      </QueryState>
    </>
  );
}

function findingMeta(f: FindingSummary, agent: string | undefined, now: number): string {
  const who = agent ?? 'agent';
  switch (f.status) {
    case 'filed':
      return `${f.issue ? `#${f.issue.number} · ` : ''}${relTime(f.updated_at, now)}`;
    case 'suspect':
      return `${who} · awaiting repro`;
    case 'repro_queued':
    case 'repro_running':
    case 'reproduced': {
      const ok = f.repro_attempts.filter((a) => a.outcome === 'reproduced').length;
      return `${who} · repro ${ok}/${Math.max(f.repro_attempts.length, 1)}`;
    }
    case 'confirmed':
      return `${who} · ${f.repro_steps} repro steps · ${relTime(f.updated_at, now)}`;
    default:
      return `${who} · ${FINDING_UI[f.status].label.toLowerCase()} · ${relTime(f.updated_at, now)}`;
  }
}

/** The right column: the latest findings, then what the engine cost this week. */
function OverviewSide({ findings, now }: { findings: FindingSummary[]; now: number }) {
  return (
    <div className="overview-side">
      <Card title="Latest findings" testId="latest-findings">
        <div className="sep-list" style={{ borderTop: '1px solid var(--border-default)' }}>
          <LatestFindings findings={findings.slice(0, 5)} now={now} />
        </div>
      </Card>
      <EngineCostCard />
    </div>
  );
}

function LatestFindings({ findings, now }: { findings: FindingSummary[]; now: number }) {
  if (!findings.length) return <div className="empty">No findings yet.</div>;
  return (
    <>
      {findings.map((f) => (
        <Link key={f.id} to={`/findings/${f.id}`} className="finding-item">
          <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
          <span className="title">{f.title}</span>
          <span className="meta">{findingMeta(f, f.reported_by?.name, now)}</span>
        </Link>
      ))}
    </>
  );
}

/**
 * One agent in Overview › Agents. The row opens its live feed while the agent is live, else its session in the session
 * player (Runs); the name is the link for keyboard users.
 */
function AgentRow({
  agent: a,
  ctx,
  steps,
  personas,
  now,
}: {
  agent: Agent;
  ctx: AgentContext | undefined;
  steps: readonly Step[];
  personas: readonly Persona[];
  now: number;
}) {
  const navigate = useNavigate();
  const last = steps.at(-1);
  const job = ctx?.job ?? null;
  const badge = agentBadge(a, job);
  const sessionId = ctx?.session?.id;
  const sph = a.status === 'busy' ? stepsPerHour(steps, now) : null;
  const to = isLiveAgent(a) ? `/live?agent=${a.id}` : sessionId ? `/runs?session=${sessionId}` : null;
  return (
    <tr className={to ? 'clickable' : undefined} onClick={to ? () => navigate(to) : undefined}>
      <td>{to ? <RowLink to={to}>{a.name}</RowLink> : a.name}</td>
      <td className="ellipsis" style={{ maxWidth: 160 }}>
        {job ? personaName(personas, job.persona_id) : '—'}
      </td>
      <td className="ellipsis" style={{ maxWidth: 140 }}>
        {job ? modeLabel(job.mode, job.kind) : '—'}
        {job?.app_instance && (
          <span className="meta mono" title={job.app_instance.url} data-testid="job-app-instance">
            {' '}
            · app {job.app_instance.id}
          </span>
        )}
      </td>
      <td className="ellipsis" style={{ maxWidth: 160 }}>
        {a.status === 'busy' ? (last?.screen_at_capture.name ?? '—') : '—'}
      </td>
      <td>{sph ?? '—'}</td>
      <td>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </td>
    </tr>
  );
}
