import type { Finding, ImageRef } from '@roverqa/shared';
import { useEffect } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Badge, BlobImg, Card, Empty, ErrorNote, PageHead } from '../components/ui.js';
import {
  countByGroup,
  FINDING_GROUPS,
  FINDING_UI,
  type FindingGroupKey,
  findingActions,
  findingGroup,
  lifecycle,
  personaName,
  runNumber,
} from '../data/derive.js';
import { relTime, showCredRefs } from '../data/format.js';
import { useM, useNow, useProjectId, useQ, useSessionSteps } from '../data/hooks.js';
import { useFindingAgents } from '../data/useRun.js';

export function FindingsPage() {
  const projectId = useProjectId();
  const { findingId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const now = useNow(10_000);
  const group = (params.get('group') ?? 'all') as FindingGroupKey;
  const list = useQ('listFindings', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const all = list.data?.items ?? [];
  const counts = countByGroup(all);
  const shown = group === 'all' ? all : all.filter((f) => findingGroup(f.status) === group);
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
        sub="Every finding is re-checked before it becomes an issue"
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
      </div>
      <ErrorNote error={list.error} />
      <div className="findings-grid">
        <Card className="finding-list" testId="finding-list">
          {shown.map((f) => (
            <Link
              key={f.id}
              to={`/findings/${f.id}${group === 'all' ? '' : `?group=${group}`}`}
              className={`finding-row ${selected?.id === f.id ? 'selected' : ''}`}
            >
              <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
              <span>{f.title}</span>
              <span className="meta">
                {f.status === 'filed' && f.issue
                  ? `#${f.issue.number} · ${relTime(f.updated_at, now)}`
                  : [screenName(f.screen_id), agentOf.get(f.id), relTime(f.reported_at, now)].filter(Boolean).join(' · ')}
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
  const step = useQ('getStep', { params: { step_id: f.reported_step_id } });
  const job = useQ('getJob', step.data ? { params: { job_id: step.data.job_id } } : null);
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const action = useM('findingAction', ['listFindings', 'getFinding']);
  const run = runs.data?.items.find((r) => r.id === job.data?.run_id);
  const allowed = findingActions(f.status);
  const attempts = f.repro_attempts.length;
  const reproduced = f.repro_attempts.filter((a) => a.outcome === 'reproduced').length;
  const vision = [...f.repro_attempts].reverse().find((a) => a.vision_check)?.vision_check ?? null;
  const screens = map.data?.screens ?? [];
  const project_ = project.data;

  // Repro strip: each path step shows the screen it leads to; the last tile is the symptom (evidence screenshot).
  const screenshots = f.evidence.flatMap((e) => (e.kind === 'screenshot' ? [e] : []));
  const symptomShot: ImageRef | null = (screenshots.find((e) => e.step_id !== f.reported_step_id) ?? screenshots[0])?.image ?? null;
  // Screenshots of the latest repro run: its act steps, in order, line up with the repro path.
  const lastAttempt = f.repro_attempts.at(-1);
  const reproSessions = useQ('listJobSessions', lastAttempt ? { params: { job_id: lastAttempt.job_id } } : null);
  const reproSteps = (useSessionSteps(reproSessions.data?.[0]?.id).data ?? [])
    .filter((s) => s.tool !== 'look')
    .sort((a, b) => a.seq - b.seq);
  const tiles = f.repro_path.map((p, i) => ({
    key: `p${i}`,
    image: reproSteps[i]?.screenshot_after ?? screens.find((s) => s.id === p.expected_screen_id)?.thumbnail ?? null,
    caption: `${i + 1}. ${showCredRefs(p.instruction)}`,
    trigger: false,
  }));
  tiles.push({ key: 'symptom', image: symptomShot, caption: `${tiles.length + 1}. ${f.actual}`, trigger: true });

  const shots = f.evidence.filter((e) => e.kind === 'screenshot' || e.kind === 'crop').length;
  const hasReplay = f.evidence.some((e) => e.kind === 'replay') || f.repro_path.length > 0;
  const branch = project_?.github?.evidence_branch ?? null;

  const act = (a: 'retry_repro' | 'reject' | 'mark_known_limit' | 'file_issue') =>
    action.mutate({ params: { finding_id: f.id }, body: { action: a, note: null } });

  return (
    <Card className="finding-detail" testId="finding-detail">
      <div className="row">
        <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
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
      <div className="repro-strip" style={{ gridTemplateColumns: `repeat(${Math.max(4, tiles.length)}, minmax(0, 1fr))` }}>
        {tiles.map((t) => (
          <div key={t.key} className={`repro-step ${t.trigger ? 'trigger' : ''}`}>
            <BlobImg image={t.image} alt={t.caption} className="thumb" />
            <div className="cap">{t.caption}</div>
          </div>
        ))}
      </div>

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
      <div className="row" style={{ marginTop: 12 }}>
        {f.issue ? (
          <a className="btn primary" href={f.issue.url} target="_blank" rel="noreferrer">
            Open issue #{f.issue.number}
          </a>
        ) : (
          <button
            type="button"
            className="btn primary"
            disabled={!allowed.file || action.isPending}
            title={allowed.file ? undefined : 'Only confirmed findings become issues'}
            onClick={() => act('file_issue')}
          >
            Create GitHub issue
          </button>
        )}
        <button type="button" className="btn" disabled={!allowed.retry || action.isPending} onClick={() => act('retry_repro')}>
          Re-run repro
        </button>
        {allowed.knownLimit && (
          <button type="button" className="btn" disabled={action.isPending} onClick={() => act('mark_known_limit')}>
            Known limit
          </button>
        )}
        <button type="button" className="btn" disabled={!allowed.reject || action.isPending} onClick={() => act('reject')}>
          Dismiss
        </button>
      </div>
    </Card>
  );
}
