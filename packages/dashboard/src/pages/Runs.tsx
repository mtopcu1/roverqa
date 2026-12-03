import type { Job, Run } from '@roverqa/shared';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useStepEffects } from '../components/effects/StepEffect.js';
import { useOpenLaunch } from '../components/launch/open.js';
import { RunHold } from '../components/RunHold.js';
import { RunMetricsTable } from '../components/RunMetrics.js';
import { StepDetail, StepList } from '../components/StepViewer.js';
import { Badge, Card, chipToggle, Empty, isNotFound, ListMore, NotFound, PageHead, QueryState, RowLink, Table } from '../components/ui.js';
import { personaName, runKindLabel, type Tone } from '../data/derive.js';
import { fmtDateTime, fmtSpan, fmtTokens, toMs } from '../data/format.js';
import { useNow, usePagedList, useProjectId, useQ, useSessionSteps } from '../data/hooks.js';
import { runTag } from '../data/run-number.js';
import { assignmentsLine, blockedLine, checkerLabel, checkerSuffix } from '../data/unknown-words.js';

const RUN_TONE: Record<Run['status'], Tone> = {
  queued: 'warn',
  running: 'accent',
  paused: 'warn',
  stopping: 'neutral',
  completed: 'info',
  failed: 'danger',
  cancelled: 'neutral',
};

export function Runs() {
  const { runId } = useParams();
  const [params] = useSearchParams();
  const session = params.get('session');
  if (runId || session) return <RunReplay runId={runId ?? null} sessionParam={session} stepParam={params.get('step')} />;
  return <RunList />;
}

function RunList() {
  const projectId = useProjectId();
  const navigate = useNavigate();
  const openLaunch = useOpenLaunch();
  const now = useNow(10_000);
  const runs = usePagedList('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const items = runs.data?.items ?? [];
  return (
    <>
      <PageHead
        title="Runs"
        sub="Every fleet launch, with its report and a step-by-step replay"
        actions={
          projectId && (
            <button type="button" className="btn primary" onClick={() => openLaunch()}>
              Launch
            </button>
          )
        }
      />
      <QueryState q={runs} what="runs">
        <Card testId="runs-table">
          <Table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th>Started</th>
                <th>Duration</th>
                <th>Fleet</th>
                <th>Build</th>
                <th>Steps</th>
                <th>Screens</th>
                <th>Findings</th>
                <th>Tokens (brain / vision)</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => {
                const start = toMs(r.started_at);
                const end = toMs(r.ended_at) ?? (r.status === 'running' ? now : null);
                return (
                  <tr key={r.id} className="clickable" onClick={() => navigate(`/runs/${r.id}`)}>
                    <td>
                      <RowLink to={`/runs/${r.id}`}>{runTag(r, items, runs.data?.page.total)}</RowLink>{' '}
                      <span className="muted">{runKindLabel(r).replace(' run', '') + checkerSuffix(r)}</span>
                    </td>
                    <td>
                      <Badge tone={RUN_TONE[r.status]}>{r.status}</Badge>
                    </td>
                    <td>{fmtDateTime(r.started_at ?? r.created_at)}</td>
                    <td>{start && end ? fmtSpan(end - start) : '—'}</td>
                    <td className="ellipsis" style={{ maxWidth: 220 }}>
                      {r.fleet.map((f) => `${f.count}× ${personaName(project.data?.personas ?? [], f.persona_id)}`).join(', ')}
                    </td>
                    <td
                      className="mono secondary ellipsis"
                      style={{ maxWidth: '18ch' }}
                      title={r.build_id ?? undefined}
                      data-testid="run-build"
                    >
                      {r.build_id ?? '—'}
                    </td>
                    <td>{r.report?.steps ?? '—'}</td>
                    <td>{r.report ? `${r.report.screens_visited}/${r.report.screens_discovered}` : '—'}</td>
                    <td>{r.report?.findings_reported ?? '—'}</td>
                    <td className="secondary">
                      {r.report
                        ? `${fmtTokens(r.report.brain_tokens.input + r.report.brain_tokens.output)} / ${fmtTokens(r.report.vision_tokens.input + r.report.vision_tokens.output)}`
                        : '—'}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn xs"
                        title="Open Launch with this run's lines"
                        onClick={(e) => {
                          e.stopPropagation();
                          openLaunch({ kind: 'run', runId: r.id });
                        }}
                      >
                        Launch again
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!items.length && !runs.isLoading && <NoRuns hasProject={!!projectId} onLaunch={() => openLaunch()} />}
            </tbody>
          </Table>
          <ListMore
            shown={items.length}
            total={runs.data?.page.total}
            hasMore={runs.hasMore}
            loading={runs.loadingMore}
            onMore={runs.loadMore}
            what="runs"
          />
        </Card>
        <RunMetricsTable projectId={projectId} runs={items} runsTotal={runs.data?.page.total} />
      </QueryState>
    </>
  );
}

/** The Runs table with no runs: launch the first one, or create a project first. */
function NoRuns({ hasProject, onLaunch }: { hasProject: boolean; onLaunch: () => void }) {
  return (
    <tr>
      <td colSpan={11}>
        <div className="row empty-launch">
          {hasProject ? (
            <>
              <span className="muted">No runs yet. Launch agents to explore the app, check a goal, or test release notes.</span>
              <button type="button" className="btn primary sm" onClick={onLaunch}>
                ▶ Launch
              </button>
            </>
          ) : (
            <span className="muted">
              No runs yet. <Link to="/setup?step=target">Create a project</Link> to launch the first one.
            </span>
          )}
        </div>
      </td>
    </tr>
  );
}

// Why jobs failed or were blocked (no Claude token, a refused model call): their outcome says what to do next, so show it,
// not only on hover.
const endedBadly = (jobs: readonly Job[] | undefined) =>
  (jobs ?? []).filter((j) => (j.status === 'failed' || j.status === 'blocked') && j.outcome_summary);

/** The targets the checker assigned in the run and what came of them, the skips by reason. Nothing when none was assigned. */
function RunAssignments({ runId }: { runId: string | null }) {
  const q = useQ('getRunMetrics', runId ? { params: { run_id: runId } } : null);
  const line = assignmentsLine(q.data?.assignments);
  return line ? (
    <p className="secondary run-assignments" data-testid="run-assignments">
      {line}
    </p>
  ) : null;
}

function RunReplay({ runId, sessionParam, stepParam }: { runId: string | null; sessionParam: string | null; stepParam: string | null }) {
  const projectId = useProjectId();
  const now = useNow(1000);
  const [, setParams] = useSearchParams();
  const detail = useQ('getRun', runId ? { params: { run_id: runId } } : null);
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 200 } } : null);
  const agents = useQ('listAgents', {});
  const sessions = detail.data?.sessions ?? [];
  const sessionId = sessionParam ?? sessions[0]?.id ?? null;
  const steps = [...(useSessionSteps(sessionId).data ?? [])].sort((a, b) => a.seq - b.seq);
  const effects = useStepEffects(sessionId);
  const [pos, setPos] = useState(0);
  const [sub, setSub] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);

  // Jump to the step from the URL once steps are loaded; otherwise start at the first step.
  const stepIds = steps.map((s) => s.id).join(',');
  useEffect(() => {
    const ids = stepIds ? stepIds.split(',') : [];
    const i = stepParam ? ids.indexOf(stepParam) : -1;
    setPos(Math.max(i, 0));
    setSub(null);
  }, [stepParam, stepIds]);

  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => {
      setPos((p) => {
        if (p >= steps.length - 1) {
          setPlaying(false);
          return p;
        }
        return p + 1;
      });
      setSub(null);
    }, 1500);
    return () => clearInterval(t);
  }, [playing, steps.length]);

  const run = detail.data?.run;
  const step = steps[pos] ?? null;
  const title = run && runs.data ? `Run ${runTag(run, runs.data.items, runs.data.page.total)}`.trim() : 'Session replay';
  const failedJobs = endedBadly(detail.data?.jobs);

  if (runId && isNotFound(detail.error))
    return (
      <>
        <PageHead title="Run not found" />
        <Card>
          <NotFound what="Run" to="/runs" back="All runs" />
        </Card>
      </>
    );

  return (
    <>
      <PageHead
        title={title}
        sub={
          run ? (
            <>
              {runKindLabel(run)} · {run.status} · {checkerLabel(run)} · {fmtDateTime(run.started_at ?? run.created_at)}
              {run.report?.mission_outcome ? ` · ${run.report.mission_outcome}` : ''}
            </>
          ) : (
            'Steps of one agent session'
          )
        }
        actions={
          <Link to="/runs" className="btn">
            All runs
          </Link>
        }
      />
      <RunHold run={run} />
      {failedJobs.length > 0 && (
        <div className="notice danger" role="alert" style={{ marginBottom: 16 }}>
          {[...new Set(failedJobs.map((j) => j.outcome_summary))].map((m) => (
            <div key={m}>{m}</div>
          ))}
          {[...new Set(failedJobs.map(blockedLine).filter((m) => m !== null))].map((m) => (
            <div key={m} data-testid="job-blocked-reason">
              {m}
            </div>
          ))}
        </div>
      )}
      <RunAssignments runId={run?.id ?? null} />
      <div className="row" style={{ marginBottom: 20, gap: 16 }}>
        <div className="chips">
          {sessions.map((s) => {
            const job = detail.data?.jobs.find((j) => j.id === s.job_id);
            const agent = agents.data?.find((a) => a.id === s.agent_id);
            return (
              <button
                type="button"
                key={s.id}
                {...chipToggle(s.id === sessionId)}
                onClick={() => setParams({ session: s.id })}
                title={job?.outcome_summary ?? undefined}
              >
                {agent?.name ?? s.agent_id} · session {s.index}
                {s.app_instance_id ? ` · app ${s.app_instance_id}` : ''}
                {s.started_fresh ? ' · fresh' : ''}
              </button>
            );
          })}
        </div>
        <ReplayBar
          pos={pos}
          count={steps.length}
          playing={playing}
          onPos={(p) => {
            setPos(p);
            setSub(null);
          }}
          onPlay={() => setPlaying((v) => !v)}
        />
      </div>
      {!sessionId && !detail.isLoading ? (
        <Empty>This run has no sessions yet.</Empty>
      ) : (
        <div className="feed-grid">
          <StepDetail step={step} subIndex={sub} effects={effects} />
          <StepList
            steps={steps.slice(0, pos + 1)}
            effects={effects}
            selectedId={step?.id ?? null}
            subIndex={sub}
            now={now}
            onSelect={(id, s) => {
              const i = steps.findIndex((x) => x.id === id);
              if (i >= 0) setPos(i);
              setSub(s);
            }}
          />
        </div>
      )}
    </>
  );
}

/** The player's controls: previous, play or pause, next, and the position slider. */
function ReplayBar({
  pos,
  count,
  playing,
  onPos,
  onPlay,
}: {
  pos: number;
  count: number;
  playing: boolean;
  onPos: (pos: number) => void;
  onPlay: () => void;
}) {
  return (
    <div className="replay-bar" style={{ flex: 1 }}>
      <button type="button" className="btn sm" disabled={pos === 0} onClick={() => onPos(Math.max(0, pos - 1))} aria-label="Previous step">
        ‹
      </button>
      <button type="button" className="btn sm" disabled={!count} onClick={onPlay}>
        {playing ? 'Pause' : 'Play'}
      </button>
      <button
        type="button"
        className="btn sm"
        disabled={pos >= count - 1}
        onClick={() => onPos(Math.min(count - 1, pos + 1))}
        aria-label="Next step"
      >
        ›
      </button>
      <input
        type="range"
        min={0}
        max={Math.max(0, count - 1)}
        value={pos}
        onChange={(e) => onPos(Number(e.target.value))}
        aria-label="Replay position"
      />
      <span className="meta" style={{ minWidth: 80, textAlign: 'right' }}>
        {count ? `${pos + 1} / ${count}` : '—'}
      </span>
    </div>
  );
}
