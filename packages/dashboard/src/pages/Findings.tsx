import {
  evidenceSteps,
  type Finding,
  type FindingSummary,
  findingKind as findingKindOf,
  fullPathAppendix,
  type ReproStep,
  responseRows,
} from '@roverqa/shared';
import { Fragment, memo, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { EvidenceSteps } from '../components/evidence/EvidenceSteps.js';
import { ReproPdfButton } from '../components/evidence/ReproPdfButton.js';
import { FileIssueDialog, type FileIssueResult } from '../components/findings/FileIssueDialog.js';
import { VerdictBanner, VerificationDetails, VerificationPending } from '../components/findings/VerificationReport.js';
import { FindingWatch } from '../components/pipeline/WatchLink.js';
import { FullPath } from '../components/repro/FullPath.js';
import { FindingReason, PlainReason } from '../components/repro/PlainReason.js';
import { ReproBadge } from '../components/repro/ReproBadge.js';
import { ReproLog } from '../components/repro/ReproLog.js';
import {
  Badge,
  Card,
  chipToggle,
  Empty,
  ErrorNote,
  errorText,
  isNotFound,
  ListMore,
  NotFound,
  PageHead,
  QueryState,
} from '../components/ui.js';
import {
  confirmedFirst,
  countByGroup,
  countByRepro,
  FINDING_GROUPS,
  FINDING_UI,
  type FindingGroupKey,
  findingActions,
  findingGroup,
  kindBadge,
  lifecycle,
  matchesRepro,
  personaName,
  REPRO_FILTERS,
  type ReproFilterKey,
  reproBadge,
  reproPaths,
  STEP_ROLE_LABEL,
} from '../data/derive.js';
import { relTime } from '../data/format.js';
import { useApi, useFileIssue, useM, useNow, usePagedList, usePipeline, useProjectId, useQ, useSessionSteps } from '../data/hooks.js';
import { entryOfFinding, findingStatusLine } from '../data/pipeline-view.js';
import { runTag } from '../data/run-number.js';

export function FindingsPage() {
  const projectId = useProjectId();
  const { findingId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const now = useNow(10_000);
  const group = (params.get('group') ?? 'all') as FindingGroupKey;
  const repro = (params.get('repro') ?? null) as ReproFilterKey | null;
  const list = usePagedList('listFindings', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const all = list.data?.items ?? [];
  const counts = countByGroup(all);
  const reproCounts = countByRepro(all);
  // Confirmed findings need the user: always the first group in the list.
  const shown = confirmedFirst(group === 'all' ? all : all.filter((f) => findingGroup(f.status) === group)).filter(
    (f) => !repro || matchesRepro(f, repro),
  );
  const query = (g: FindingGroupKey, r: ReproFilterKey | null) => {
    const q = new URLSearchParams();
    if (g !== 'all') q.set('group', g);
    if (r) q.set('repro', r);
    return q;
  };
  const rowQuery = query(group, repro).toString();
  const pipeline = usePipeline().data;
  const agents = useQ('listAgents', {});
  const agentName = (id: string) => agents.data?.find((a) => a.id === id)?.name ?? id;
  // The list carries summaries: the selected finding (linked, else the first shown) is read on its own, repro paths
  // included. A linked finding outside the loaded pages is read the same way.
  const loaded = all.find((f) => f.id === findingId);
  const selectedId = findingId ?? shown[0]?.id ?? null;
  const detail = useQ('getFinding', selectedId && (list.data || findingId) ? { params: { finding_id: selectedId } } : null);
  // A link to a finding that doesn't exist says so instead of opening another one.
  const missing = !!findingId && !loaded && isNotFound(detail.error);
  const selected = missing || detail.data?.id !== selectedId ? null : detail.data;
  const screenName = (id: string | null) => map.data?.screens.find((s) => s.id === id)?.name;
  const titleOf = (id: string) => all.find((x) => x.id === id)?.title ?? id;
  // On page load: read labels and state of filed issues (rover:intended → known limit, closed → finished).
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const sync = useM('syncIssues');
  // Backfill: findings confirmed before the repro cause analysis existed get it in the background.
  const backfill = useM('backfillReproAnalysis');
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
          <>
            {reproCounts.not_analysed > 0 && projectId && (
              <button
                type="button"
                className="btn"
                data-testid="repro-backfill"
                disabled={backfill.isPending}
                title="Find the shortest repro path for confirmed and filed findings from before the analysis existed. Runs in the background."
                onClick={() => backfill.mutate({ params: { project_id: projectId } })}
              >
                Analyse {reproCounts.not_analysed} older finding{reproCounts.not_analysed === 1 ? '' : 's'}
              </button>
            )}
            <button type="button" className="btn" onClick={() => navigate('/setup?step=target')}>
              Issue repo settings
            </button>
          </>
        }
      />
      <QueryState q={list} what="findings">
        <div className="chips" style={{ marginBottom: 20 }}>
          {FINDING_GROUPS.map((g) => (
            <button type="button" key={g.key} {...chipToggle(group === g.key)} onClick={() => setParams(query(g.key, repro))}>
              {g.label} {counts[g.key]}
            </button>
          ))}
          <span className="chips-sep" aria-hidden />
          {REPRO_FILTERS.map((r) => (
            <button
              type="button"
              key={r.key}
              className={`chip repro-chip ${r.key} ${repro === r.key ? 'active' : ''}`}
              data-testid={`repro-filter-${r.key}`}
              aria-pressed={repro === r.key}
              onClick={() => setParams(query(group, repro === r.key ? null : r.key))}
            >
              {r.label} {reproCounts[r.key]}
            </button>
          ))}
        </div>
        <ErrorNote error={backfill.error ?? (sync.error ? new Error(`Couldn't sync filed issues: ${errorText(sync.error)}`) : null)} />
        {backfill.data && (
          <div className="notice info" data-testid="repro-backfill-note">
            {backfill.data.started.length
              ? `Finding the shortest path for ${backfill.data.started.length} finding${backfill.data.started.length === 1 ? '' : 's'} in the background.`
              : 'Every confirmed and filed finding is already analysed.'}
          </div>
        )}
        <div className={`findings-grid ${findingId ? 'linked' : ''}`}>
          <Card className="finding-list" testId="finding-list">
            {shown.map((f) => (
              <FindingRow
                key={f.id}
                finding={f}
                to={`/findings/${f.id}${rowQuery ? `?${rowQuery}` : ''}`}
                selected={selectedId === f.id}
                mergedInto={f.duplicate_of ? titleOf(f.duplicate_of) : null}
                status={findingStatusLine(f, entryOfFinding(pipeline, f.id), agentName)}
                meta={
                  f.issue
                    ? relTime(f.updated_at, now)
                    : [screenName(f.screen_id), f.reported_by?.name, relTime(f.reported_at, now)].filter(Boolean).join(' · ')
                }
              />
            ))}
            {!shown.length && !list.isLoading && <Empty>No findings here.</Empty>}
            <ListMore
              shown={all.length}
              total={list.data?.page.total}
              hasMore={list.hasMore}
              loading={list.loadingMore}
              onMore={list.loadMore}
              what="findings"
            />
          </Card>
          {missing ? (
            <Card className="finding-detail">
              <NotFound what="Finding" to="/findings" back="All findings" />
            </Card>
          ) : selected ? (
            <FindingDetail
              key={selected.id}
              finding={selected}
              agent={all.find((f) => f.id === selected.id)?.reported_by?.name}
              mergedInto={selected.duplicate_of ? titleOf(selected.duplicate_of) : null}
              status={findingStatusLine(selected, entryOfFinding(pipeline, selected.id), agentName)}
            />
          ) : selectedId ? (
            <Card className="finding-detail">
              <QueryState q={detail} what="finding" />
            </Card>
          ) : (
            <Card className="finding-detail">{<Empty>Select a finding.</Empty>}</Card>
          )}
        </div>
      </QueryState>
    </>
  );
}

/**
 * One row of the findings list. Memoized: the page re-renders whenever any of its queries settles (agents, map,
 * pipeline, the selected finding), and a list of 500 rows re-rendered on each of those was most of the page's work.
 * Every prop is a string, a flag or the finding itself, which the query cache keeps identical while it is unchanged.
 */
const FindingRow = memo(function FindingRow({
  finding: f,
  to,
  selected,
  mergedInto,
  status,
  meta,
}: {
  finding: FindingSummary;
  to: string;
  selected: boolean;
  mergedInto: string | null;
  status: string;
  meta: string;
}) {
  return (
    <div className="finding-row-wrap">
      <Link
        to={to}
        className={`finding-row ${selected ? 'selected' : ''} ${f.status === 'confirmed' ? 'confirmed' : ''}`}
        aria-current={selected ? 'true' : undefined}
        data-status={f.status}
      >
        <span className="row-badges">
          <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
          <KindBadge finding={f} />
          <ReproBadge badge={reproBadge(f)} />
        </span>
        <span>{f.title}</span>
        {mergedInto !== null && (
          <span className="meta c-warn" data-testid="merged-into">
            Merged into "{mergedInto}"
          </span>
        )}
        <span className="meta status-line" data-testid="status-line">
          {status}
        </span>
        <span className="meta">{meta}</span>
      </Link>
      {f.issue && (
        <a className="issue-ref row-issue-link" href={f.issue.url} target="_blank" rel="noreferrer" data-testid="row-issue-link">
          Open issue #{f.issue.number} ↗
        </a>
      )}
    </div>
  );
});

function FindingDetail({
  finding: f,
  agent,
  status,
  mergedInto,
}: {
  finding: Finding;
  agent: string | undefined;
  status: string;
  /** The cluster head's title when this finding is merged into it. */
  mergedInto: string | null;
}) {
  const projectId = useProjectId();
  const api = useApi();
  const step = useQ('getStep', { params: { step_id: f.reported_step_id } });
  const job = useQ('getJob', step.data ? { params: { job_id: step.data.job_id } } : null);
  const project = useQ('getProject', projectId ? { params: { project_id: projectId } } : null);
  const runs = useQ('listRuns', projectId ? { params: { project_id: projectId }, query: { limit: 500 } } : null);
  const map = useQ('getMap', projectId ? { params: { project_id: projectId } } : null);
  const action = useM('findingAction');
  const fileIssue = useFileIssue();
  const [filed, setFiled] = useState<FileIssueResult | null>(null);
  const file = () =>
    fileIssue.mutate(f.id, {
      onSuccess: (x) =>
        setFiled(
          x.issue ? { ok: true, issue: x.issue } : { ok: false, error: new Error('Control filed the finding but returned no issue.') },
        ),
      onError: (error) => setFiled({ ok: false, error }),
    });
  const run = runs.data?.items.find((r) => r.id === job.data?.run_id);
  const runLabel = run && runs.data ? `run ${runTag(run, runs.data.items, runs.data.page.total)}`.trim() : null;
  const allowed = findingActions(f.status);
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
  // Direct path first (repro cause analysis): the layer's short path once one won. The full path (everything Rover did
  // up to the trigger) sits in a collapsed section, its steps that matter marked. Live repro screenshots belong to the
  // confirmation path only.
  // An engine-verified finding: the engine's shortest steps are the direct path and its recording the full one, with
  // the steps that matter marked, until a cause analysis finds a direct path of its own.
  const verification = useQ('getFindingVerification', { params: { finding_id: f.id } }).data ?? null;
  const report = verification?.report ?? null;
  const paths = reproPaths(f);
  const engineDirect = !paths.short && report?.shortest_steps.length ? report.shortest_steps : null;
  const direct = paths.short ?? engineDirect;
  const engineFull = engineDirect && report?.full_path?.length ? report.full_path : null;
  const fullPath = engineFull ? engineFull.map((s) => s.step) : paths.full;
  const stepsOf = (path: ReproStep[]) =>
    evidenceSteps(
      { ...f, repro_path: path },
      {
        ...(path === f.repro_path ? { sessionShots: reproSteps.map((s) => s.screenshot_after) } : {}),
        screenThumb: (id) => screens.find((s) => s.id === id)?.thumbnail,
      },
    );
  const marksOf = (path: ReproStep[], full: boolean) =>
    path.map((s, i) => ({
      role: s.role ? STEP_ROLE_LABEL[s.role] : '',
      relevance: s.relevance ?? null,
      reason: s.reason ?? null,
      dim: full && !!direct && !(engineFull ? engineFull[i]?.in_shortest : s.relevance),
    }));
  const steps = stepsOf(direct ?? fullPath);
  const badge = reproBadge(f);
  const timing = responseRows(f);
  const analysis = f.repro_analysis ?? null;
  const unexplained = analysis?.status === 'done' && analysis.layer === 'unexplained';
  const screen = screens.find((s) => s.id === f.screen_id);

  const shots = f.evidence.filter((e) => e.kind === 'screenshot' || e.kind === 'crop').length;
  const hasReplay = f.evidence.some((e) => e.kind === 'replay') || f.repro_path.length > 0;
  const branch = project_?.github?.evidence_branch ?? null;
  const act = (a: 'retry_repro' | 'reject' | 'mark_known_limit' | 'analyze_repro' | 'unmerge') =>
    action.mutate({ params: { finding_id: f.id }, body: { action: a, note: null } });

  return (
    <Card className={`finding-detail ${f.status === 'confirmed' ? 'confirmed' : ''}`} testId="finding-detail">
      <div className="row">
        <Badge tone={FINDING_UI[f.status].tone}>{FINDING_UI[f.status].label}</Badge>
        <KindBadge finding={f} />
        {f.issue && (
          <a className="issue-link" href={f.issue.url} target="_blank" rel="noreferrer" data-testid="finding-issue-link">
            {f.issue.repo}#{f.issue.number} ↗
          </a>
        )}
        <span className="meta">
          Found by {agent ?? 'an agent'}
          {job.data ? ` · ${personaName(project_?.personas ?? [], job.data.persona_id)}` : ''}
          {runLabel ? ` · ${runLabel}` : ''} · {f.severity}
        </span>
        <FindingWatch finding={f} />
      </div>
      <h2>{f.title}</h2>
      <p className="meta status-line" data-testid="status-line">
        {status}
      </p>
      {/* Verdict and cause first: on a phone they are what fits above the fold. */}
      {report && verification ? (
        <VerdictBanner report={report} strategies={verification.strategies} issue={f.issue} />
      ) : (
        verification && <VerificationPending verification={verification} />
      )}
      <div className="stepper" data-testid="lifecycle">
        {lifecycle(f).map((s) => (
          <span key={s.key} className={`stage ${s.state === 'pending' ? 'pending' : s.state === 'current' ? `current ${s.tone}` : ''}`}>
            {s.state === 'done' && <span className="tick">✓</span>}
            {s.state === 'failed' && <span className="c-danger">✕</span>}
            {s.label}
          </span>
        ))}
      </div>

      <div className="repro-head">
        <div className="secondary" style={{ fontSize: 12 }}>
          Steps to reproduce
          {attempts ? ` · replayed ${reproduced}/${attempts} time${attempts === 1 ? '' : 's'} on a fresh app` : ' · not replayed yet'}
        </div>
        <ReproBadge badge={badge} />
        <span className="spacer" />
        {badge && badge.state !== 'analysing' && (
          <button
            type="button"
            className="btn sm"
            data-testid="repro-analyze"
            disabled={action.isPending}
            title="Find the shortest path that still reproduces this bug (runs in the background)"
            onClick={() => act('analyze_repro')}
          >
            {badge.state === 'not_analysed' ? 'Find shortest path' : 'Analyse again'}
          </button>
        )}
      </div>
      {analysis?.note && <p className="meta repro-note">{analysis.note}</p>}
      {f.repro_path.length === 0 && !direct && (
        <p className="meta" style={{ margin: '8px 0 0' }}>
          As reported: {f.reported_steps}
        </p>
      )}
      {direct ? (
        <EvidenceSteps findingId={f.id} steps={steps} url={api.blobUrl} marks={marksOf(direct, false)} />
      ) : unexplained ? (
        <div className="notice warn repro-missing" data-testid="cause-not-found">
          <strong>Cause not found.</strong> No shorter path reproduced this bug, so there is no direct path. The full path below is the only
          known way to reproduce it.
        </div>
      ) : (
        <div className="notice repro-missing" data-testid="direct-pending">
          {/direct path/.test(status) ? status : `Direct path not computed yet · ${status}`}
        </div>
      )}
      {fullPath.length > 0 && (
        <FullPath
          steps={fullPath.length}
          note={direct ? 'Everything Rover did up to the trigger. Steps not needed for the bug are faded.' : undefined}
        >
          <EvidenceSteps
            findingId={f.id}
            steps={direct ? stepsOf(fullPath) : steps}
            url={api.blobUrl}
            marks={analysis || engineFull ? marksOf(fullPath, true) : undefined}
          />
        </FullPath>
      )}
      {analysis && analysis.hypotheses.length > 0 && <ReproLog analysis={analysis} projectId={projectId} />}
      {verification && verification.state !== 'none' && <VerificationDetails verification={verification} />}

      <div className="checks">
        <div className="check">
          <div className="k">Vision check</div>
          {vision ? (
            <>
              "{vision.question}" → {vision.answer}
              <div className="meta" style={{ marginTop: 4 }}>
                <PlainReason raw={vision.explanation} />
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
            <Link to={`/findings/${f.duplicate_of}`} className="c-warn" data-testid="merged-into-link">
              Merged into "{mergedInto ?? f.duplicate_of}"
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
        {timing.length > 0 && (
          <div className="check" data-testid="response-times">
            <div className="k">Response time</div>
            <table className="response-times">
              <tbody>
                {timing.map((r, i) => (
                  <Fragment key={r.id}>
                    {r.group && r.group !== timing[i - 1]?.group ? (
                      <tr className="response-group" data-testid="response-group">
                        <th colSpan={2} scope="rowgroup" className="meta">
                          {r.group}
                        </th>
                      </tr>
                    ) : null}
                    <tr>
                      <th scope="row">{r.run}</th>
                      <td>
                        {r.measured}
                        {r.reproduced ? <span className="c-accent"> · reproduced</span> : null}
                      </td>
                    </tr>
                  </Fragment>
                ))}
              </tbody>
            </table>
            {f.timing && (
              <div className="meta" style={{ marginTop: 4 }}>
                Grace period {f.timing.discovery.grace_ms} ms
                {findingKindOf(f) === 'slow_response' ? ` · slow from ${f.timing.discovery.slow_response_ms} ms` : ''}
              </div>
            )}
          </div>
        )}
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
      <FindingReason finding={f} />
      <div className="row finding-actions">
        {/* Open issue (or Create issue) and Re-run: pinned to the bottom of the window on a phone. */}
        <div className="finding-actions-pin" data-testid="finding-actions-pin">
          <IssueAction
            finding={f}
            canFile={allowed.file}
            noRepo={!!project_ && !project_.github}
            pending={fileIssue.isPending}
            disabled={fileIssue.isPending || action.isPending || !project_}
            onFile={file}
          />
          {allowed.retry && (
            <button type="button" className="btn" disabled={action.isPending} onClick={() => act('retry_repro')}>
              Re-run repro
            </button>
          )}
        </div>
        <ReproPdfButton
          api={api}
          finding={f}
          steps={steps}
          appendix={fullPathAppendix(f, direct ?? fullPath)}
          cover={{
            area: screen?.identity_key.area ?? null,
            screen: screen?.name ?? null,
            run: runLabel,
          }}
        />
        {allowed.unmerge && (
          <button
            type="button"
            className="btn"
            disabled={action.isPending}
            title="A different bug: take it out of the cluster and verify it on its own"
            onClick={() => act('unmerge')}
          >
            Unmerge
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
      {filed && (
        <FileIssueDialog
          result={filed}
          hasGithub={!!project_?.github}
          retrying={fileIssue.isPending}
          onRetry={file}
          onClose={() => setFiled(null)}
          returnFocus={() =>
            document.querySelector<HTMLElement>(
              '[data-testid="finding-detail"] [data-testid="open-issue"], [data-testid="finding-detail"] [data-testid="file-issue"]',
            )
          }
        />
      )}
    </Card>
  );
}

/** "Slow response 1.8 s" or "No reaction" next to the status; nothing for a bug. */
function KindBadge({ finding }: { finding: Pick<FindingSummary, 'kind' | 'timing'> }) {
  const k = kindBadge(finding);
  if (!k) return null;
  return (
    <span className="kind-badge" data-testid="kind-badge" data-kind={finding.kind}>
      <Badge tone={k.tone}>{k.label}</Badge>
    </span>
  );
}

/** Open the finding's issue, or create it when its status allows filing (or say how to connect a repository). */
function IssueAction({
  finding: f,
  canFile,
  noRepo,
  pending,
  disabled,
  onFile,
}: {
  finding: Finding;
  canFile: boolean;
  noRepo: boolean;
  pending: boolean;
  disabled: boolean;
  onFile: () => void;
}) {
  if (f.issue)
    return (
      <a className="btn primary" href={f.issue.url} target="_blank" rel="noreferrer" data-testid="open-issue">
        Open issue #{f.issue.number}
      </a>
    );
  if (!canFile) return null;
  // No repository to file to: say how to connect one instead of letting the click fail.
  if (noRepo)
    return (
      <span className="row file-issue-off" data-testid="file-issue-disabled">
        <button type="button" className="btn primary" disabled aria-describedby="file-issue-hint">
          Create GitHub issue
        </button>
        <span id="file-issue-hint" className="meta">
          <Link to="/settings/github">Connect a GitHub repository in Settings</Link> to file issues
        </span>
      </span>
    );
  return (
    <button type="button" className="btn primary" disabled={disabled} aria-busy={pending} data-testid="file-issue" onClick={onFile}>
      {pending ? (
        <>
          <span className="spinner" aria-hidden /> Creating issue…
        </>
      ) : (
        'Create GitHub issue'
      )}
    </button>
  );
}
