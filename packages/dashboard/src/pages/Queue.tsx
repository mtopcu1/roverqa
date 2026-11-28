// Queue: what Rover works on now and next. Running findings first (with Watch live), then the queue in the order
// agents take it, with up / down / Run next; explore and discovery jobs listed apart. Moves show at once and are
// corrected by control's answer (or rolled back when it refuses).
import { type FindingPriorityRequest, type Pipeline, type PipelineFinding, queuedLine, statusLine } from '@roverqa/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { Badge, Card, Empty, ErrorNote, PageHead, QueryState } from '../components/ui.js';
import { personaName } from '../data/derive.js';
import { relTime } from '../data/format.js';
import { qk, useApi, useNow, usePipeline, useProjectId, useQ } from '../data/hooks.js';
import { activeFindings, moveInPipeline, queuedFindings } from '../data/pipeline-view.js';

const SEVERITY_TONE = { S1: 'danger', S2: 'warn', S3: 'info', S4: 'neutral' } as const;

export function Queue() {
  const projectId = useProjectId();
  const api = useApi();
  const qc = useQueryClient();
  const now = useNow(10_000);
  const pipeline = usePipeline();
  const agents = useQ('listAgents', {});
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const [error, setError] = useState<unknown>(null);
  const agentName = (id: string) => agents.data?.find((a) => a.id === id)?.name ?? id;
  const key = projectId ? qk('getPipeline', { params: { project_id: projectId } }) : null;

  const move = async (findingId: string, position: FindingPriorityRequest['position']) => {
    if (!projectId || !key) return;
    setError(null);
    const before = qc.getQueryData<Pipeline>(key);
    if (before) qc.setQueryData(key, moveInPipeline(before, findingId, position));
    try {
      const after = await api.call('setFindingPriority', { params: { project_id: projectId, finding_id: findingId }, body: { position } });
      qc.setQueryData(key, after);
    } catch (e) {
      if (before) qc.setQueryData(key, before);
      setError(e);
      qc.invalidateQueries({ queryKey: key });
    }
  };

  const p = pipeline.data;
  const active = p ? activeFindings(p) : [];
  const queued = p ? queuedFindings(p) : [];
  const jobs = p?.jobs ?? [];
  const empty = p && !active.length && !queued.length && !jobs.length;

  return (
    <>
      <PageHead title="Queue" sub="What Rover works on now and next. Move a finding up, or run it next." />
      {error ? <ErrorNote error={error} /> : null}
      <QueryState q={pipeline} what="the queue">
        {empty && (
          <Card testId="queue-empty">
            <Empty>
              Nothing running or queued. A finding shows up here as soon as an agent reports it, and stays until it is confirmed or dropped.
            </Empty>
          </Card>
        )}
        {p && !empty && (
          <div className="queue">
            <Card title={`Running (${active.length})`} testId="queue-running">
              {active.map((f) => (
                <QueueRow key={f.finding_id} f={f} now={now} line={statusLine(f, agentName)}>
                  {f.agent_id && (
                    <Link className="btn sm" to={`/live?agent=${f.agent_id}`} data-testid="watch-live">
                      Watch live
                    </Link>
                  )}
                </QueueRow>
              ))}
              {!active.length && <Empty>Nothing running.</Empty>}
            </Card>
            <Card title={`Queued (${queued.length})`} testId="queue-queued">
              {queued.map((f, i) => (
                <QueueRow key={f.finding_id} f={f} now={now} line={statusLine(f, agentName)}>
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={`Move "${f.title}" up`}
                    disabled={i === 0}
                    onClick={() => move(f.finding_id, 'up')}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    aria-label={`Move "${f.title}" down`}
                    disabled={i === queued.length - 1}
                    onClick={() => move(f.finding_id, 'down')}
                  >
                    ↓
                  </button>
                  <button type="button" className="btn sm" disabled={i === 0} onClick={() => move(f.finding_id, 'next')}>
                    Run next
                  </button>
                </QueueRow>
              ))}
              {!queued.length && <Empty>The queue is empty.</Empty>}
            </Card>
            {jobs.length > 0 && (
              <Card title={`Explore and discovery (${jobs.length})`} testId="queue-jobs">
                {jobs.map((j) => (
                  <div key={j.job_id} className="queue-row" data-testid="queue-job">
                    <span className="queue-pos">{j.position ?? ''}</span>
                    <span className="queue-main">
                      <span className="queue-title">
                        {j.kind === 'mission' ? 'Mission' : 'Discovery'} · {personaName(project.data?.personas ?? [], j.persona_id)}
                        {j.run_id && (
                          <>
                            {' · '}
                            <Link to={`/runs/${j.run_id}`}>open run</Link>
                          </>
                        )}
                      </span>
                      <span className="meta">
                        {j.state === 'queued'
                          ? queuedLine(j.position, j.wait_reason)
                          : j.agent_id
                            ? `Running on ${agentName(j.agent_id)} · started ${relTime(j.started_at, now)}`
                            : 'Waiting for an agent'}
                      </span>
                    </span>
                    <span className="queue-actions">
                      {j.agent_id && j.state === 'running' && (
                        <Link className="btn sm" to={`/live?agent=${j.agent_id}`}>
                          Watch live
                        </Link>
                      )}
                    </span>
                  </div>
                ))}
              </Card>
            )}
          </div>
        )}
      </QueryState>
    </>
  );
}

function QueueRow({ f, now, line, children }: { f: PipelineFinding; now: number; line: string; children?: React.ReactNode }) {
  const since =
    f.state === 'queued' ? `queued ${relTime(f.queued_at, now)}` : f.started_at ? `started ${relTime(f.started_at, now)}` : null;
  return (
    <div className="queue-row" data-testid="queue-row" data-finding={f.finding_id} data-state={f.state}>
      <span className="queue-pos" data-testid="queue-position">
        {f.position ?? ''}
      </span>
      <span className="queue-main">
        <span className="queue-title">
          <Badge tone={SEVERITY_TONE[f.severity]}>{f.severity}</Badge>
          <Link to={`/findings/${f.finding_id}`}>{f.title}</Link>
        </span>
        <span className="meta" data-testid="status-line">
          {line}
          {since ? ` · ${since}` : ''}
        </span>
      </span>
      <span className="queue-actions">{children}</span>
    </div>
  );
}
