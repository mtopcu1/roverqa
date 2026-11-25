import { evidenceSteps, type Finding } from '@roverqa/shared';
import { useEffect } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { ReproPdfButton } from '../components/evidence/ReproPdfButton.js';
import { filterFindings } from '../components/repro/model.js';
import { ReproBadge } from '../components/repro/ReproBadge.js';
import { ReproSteps } from '../components/repro/ReproSteps.js';
import { UnexplainedChip } from '../components/repro/UnexplainedChip.js';
import { Badge, Card, Empty, ErrorNote, PageHead } from '../components/ui.js';
import {
  confirmedFirst,
  countByGroup,
  FINDING_GROUPS,
  FINDING_UI,
  type FindingGroupKey,
  findingActions,
  findingGroup,
  findingReason,
  lifecycle,
  personaName,
  runNumber,
} from '../data/derive.js';
import { relTime } from '../data/format.js';
import { useApi, useM, useNow, useProjectId, useQ, useSessionSteps } from '../data/hooks.js';
import { useFindingAgents } from '../data/useRun.js';

export function FindingsPage() {
  const projectId = useProjectId();
  const { findingId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const now = useNow(10_000);
  const group = (params.get('group') ?? 'all') as FindingGroupKey | 'unexplained';
  const list = useQ('listFindings', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const all = list.data?.items ?? [];
  const counts = countByGroup(all);
  // Confirmed findings need the user: always the first group in the list.
  const shown = confirmedFirst(filterFindings(all, group, findingGroup));
  const agentOf = useFindingAgents(shown);
  const selected = all.find((f) => f.id === findingId) ?? shown[0] ?? null;
  const screenName = (id: string | null) => map.data?.screens.find((s) => s.id === id)?.name;
  // On page load: read labels and state of filed issues (rover:intended → known limit, closed → finished).
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const sync = useM('syncIssues', ['listFindings', 'getFinding', 'getProject']);
  const hasGithub = !!project.data?.github;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per project and page load.
  useEffect(() => {
    if (projectId && hasGithub) sync.mutate({ params: { project_id: projectId } });
  }, [projectId, hasGithub]);

  return (
    <>
      <PageHead
        title="Findings"
        sub={
          <>
            {counts.confirmed > 0 && (
              <>
                <span className="c-accent confirmed-count" data-testid="confirmed-count">
                  {counts.confirmed} confirmed, ready to file
                </span>
                {' · '}
              </>
            )}
            Every finding is re-checked before it becomes an issue
          </>
        }
        actions={
          <button type="button" className="btn" onClick={() => navigate('/setup?step=target')}>
            Settings: issue repo
          </button>
        }
      />
      <div className="chips" style={{ marginBottom: 20 }}>
        {FINDING_GROUPS.map((g) => (
          <button
            type="button"
            key={g.key}
            className={`chip ${group === g.key ? 'active' : ''}`}
            onClick={() => setParams(g.key === 'all' ? {} : { group: g.key })}
          >
            {g.label} {counts[g.key]}
          </button>
        ))}
        <UnexplainedChip findings={all} active={group === 'unexplained'} onSelect={() => setParams({ group: 'unexplained' })} />
      </div>
      <ErrorNote error={list.error} />
      <div className="findings-grid">
        <Card className="finding-list" testId="finding-list">
          {shown.map((f) => (
            <Link
              key={f.id}
              to={`/findings/${f.id}${group === 'all' ? '' : `?group=${group}`}`}
              className={`finding-row ${selected?.id === f.id ? 'selected' : ''} ${f.status === 'confirmed' ? 'confirmed' : ''}`}
              data-status={f.status}
            >
              <span className="row finding-badges">
                <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
                <ReproBadge finding={f} />
              </span>
              <span>{f.title}</span>
              <span className="meta">
                {f.issue ? (
                  <>
                    <span className="issue-ref">Issue #{f.issue.number}</span> · {relTime(f.updated_at, now)}
                  </>
                ) : (
                  [screenName(f.screen_id), agentOf.get(f.id), relTime(f.reported_at, now)].filter(Boolean).join(' · ')
                )}
              </span>
            </Link>
          ))}
          {!shown.length && !list.isLoading && <Empty>No findings here.</Empty>}
        </Card>
        {selected ? (
          <FindingDetail finding={selected} agent={agentOf.get(selected.id)} />
        ) : (
          <Card className="finding-detail">{<Empty>Select a finding.</Empty>}</Card>
        )}
      </div>
    </>
  );
}

function FindingDetail({ finding: f, agent }: { finding: Finding; agent: string | undefined }) {
  const projectId = useProjectId();
  const api = useApi();
  const step = useQ('getStep', { params: { step_id: f.reported_step_id } });
  const job = useQ('getJob', step.data ? { params: { job_id: step.data.job_id } } : null);
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const action = useM('findingAction', ['listFindings', 'getFinding']);
  const run = runs.data?.items.find((r) => r.id === job.data?.run_id);
  const allowed = findingActions(f.status);
  const reason = findingReason(f);
  const attempts = f.repro_attempts.length;
  const reproduced = f.repro_attempts.filter((a) => a.outcome === 'reproduced').length;
  const vision = [...f.repro_attempts].reverse().find((a) => a.vision_check)?.vision_check ?? null;
  const screens = map.data?.screens ?? [];
  const project_ = project.data;

  // Steps to reproduce: each path step with the screen it leads to (the latest repro run's screenshot when there is one),
  // then the symptom check. The same list makes the PDF (control builds it from the same helper).
  const lastAttempt = f.repro_attempts.at(-1);
  const reproSessions = useQ('listJobSessions', lastAttempt ? { params: { job_id: lastAttempt.job_id } } : null);
  const reproSteps = (useSessionSteps(reproSessions.data?.[0]?.id).data ?? [])
    .filter((s) => s.tool !== 'look')
    .sort((a, b) => a.seq - b.seq);
  const steps = evidenceSteps(f, {
    sessionShots: reproSteps.map((s) => s.screenshot_after),
    screenThumb: (id) => screens.find((s) => s.id === id)?.thumbnail,
  });
  const screen = screens.find((s) => s.id === f.screen_id);

  const shots = f.evidence.filter((e) => e.kind === 'screenshot' || e.kind === 'crop').length;
  const hasReplay = f.evidence.some((e) => e.kind === 'replay') || f.repro_path.length > 0;
  const branch = project_?.github?.evidence_branch ?? null;

  const act = (a: 'retry_repro' | 'reject' | 'mark_known_limit' | 'file_issue') =>
    action.mutate({ params: { finding_id: f.id }, body: { action: a, note: null } });

  return (
    <Card className={`finding-detail ${f.status === 'confirmed' ? 'confirmed' : ''}`} testId="finding-detail">
      <div className="row">
        <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
        {f.issue && (
          <a className="issue-link" href={f.issue.url} target="_blank" rel="noreferrer" data-testid="finding-issue-link">
            {f.issue.repo}#{f.issue.number} ↗
          </a>
        )}
        <span className="meta">
          Found by {agent ?? 'an agent'}
          {job.data ? ` · ${personaName(project_?.personas ?? [], job.data.persona_id)}` : ''}
          {run && runs.data ? ` · run #${runNumber(run, runs.data.items)}` : ''} · {f.severity}
        </span>
      </div>
      <h2>{f.title}</h2>
      <div className="stepper" data-testid="lifecycle">
        {lifecycle(f).map((s) => (
          <span key={s.key} className={`stage ${s.state === 'pending' ? 'pending' : s.state === 'current' ? `current ${s.tone}` : ''}`}>
            {s.state === 'done' && <span className="tick">✓</span>}
            {s.state === 'failed' && <span className="c-danger">✕</span>}
            {s.label}
          </span>
        ))}
      </div>

      <div className="secondary" style={{ fontSize: 12 }}>
        Steps to reproduce
        {attempts ? ` · replayed ${reproduced}/${attempts} time${attempts === 1 ? '' : 's'} on a fresh app` : ' · not replayed yet'}
      </div>
      {f.repro_path.length === 0 && (
        <p className="meta" style={{ margin: '8px 0 0' }}>
          As reported: {f.reported_steps}
        </p>
      )}
      <ReproSteps finding={f} steps={steps} url={api.blobUrl} screenThumb={(id) => screens.find((s) => s.id === id)?.thumbnail} />

      <div className="checks">
        <div className="check">
          <div className="k">Vision check</div>
          {vision ? (
            <>
              "{vision.question}" → {vision.answer}
              <div className="meta" style={{ marginTop: 4 }}>
                {vision.explanation}
              </div>
            </>
          ) : (
            <>
              "{f.symptom_check}" <span className="muted">→ not run yet</span>
            </>
          )}
        </div>
        <div className="check">
          <div className="k">Duplicate check</div>
          {f.duplicate_of ? (
            <Link to={`/findings/${f.duplicate_of}`} className="c-warn">
              Same bug as an existing finding
            </Link>
          ) : f.status === 'confirmed' || f.status === 'filed' ? (
            <>
              No similar finding
              {f.issue?.seen_again_count ? ` · seen again ${f.issue.seen_again_count}×` : ''}
            </>
          ) : (
            <span className="muted">Runs after the repro</span>
          )}
        </div>
        <div className="check">
          <div className="k">Expected vs actual</div>
          Expected: {f.expected}
          <br />
          Actual: {f.actual}
        </div>
      </div>

      <div className="evidence-line mono">
        {branch ? 'Evidence branch' : 'Evidence'} {branch ? <span className="secondary">{branch}</span> : null} · {shots} screenshot
        {shots === 1 ? '' : 's'}
        {hasReplay ? ' · replay script' : ''}
      </div>
      <ErrorNote error={action.error} />
      {/* Only actions the current status allows; otherwise the reason, as text. */}
      {reason && (
        <p className="meta finding-reason" data-testid="finding-reason">
          {reason}
        </p>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        {f.issue ? (
          <a className="btn primary" href={f.issue.url} target="_blank" rel="noreferrer">
            Open issue #{f.issue.number}
          </a>
        ) : (
          allowed.file && (
            <button type="button" className="btn primary" disabled={action.isPending} onClick={() => act('file_issue')}>
              Create GitHub issue
            </button>
          )
        )}
        <ReproPdfButton
          api={api}
          finding={f}
          steps={steps}
          cover={{
            area: screen?.identity_key.area ?? null,
            screen: screen?.name ?? null,
            run: run && runs.data ? `run #${runNumber(run, runs.data.items)}` : null,
          }}
        />
        {allowed.retry && (
          <button type="button" className="btn" disabled={action.isPending} onClick={() => act('retry_repro')}>
            Re-run repro
          </button>
        )}
        {allowed.knownLimit && (
          <button type="button" className="btn" disabled={action.isPending} onClick={() => act('mark_known_limit')}>
            Known limit
          </button>
        )}
        {allowed.reject && (
          <button type="button" className="btn" disabled={action.isPending} onClick={() => act('reject')}>
            Dismiss
          </button>
        )}
      </div>
    </Card>
  );
}
