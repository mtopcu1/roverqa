// Fixture mode: the pipeline (GET /projects/{id}/pipeline) derived from the sample data, and the finding priority
// moves (POST …/priority), so the Queue view works without control.
import type { Finding, FindingPriorityRequest, Job, Pipeline, PipelineFinding, PipelineStage } from '@roverqa/shared';

const ACTIVE: Job['status'][] = ['assigned', 'starting', 'running', 'paused', 'stopping'];
const IN_PIPELINE: Finding['status'][] = ['repro_queued', 'repro_running', 'reproduced'];

/** The stage a fixture finding is in, from its analysis (layered repro) or its last attempt. */
export function fixtureStage(f: Finding, attemptsOfJob: number, of: number): PipelineStage {
  const a = f.repro_analysis;
  const stage = a?.status === 'running' ? a.stage : 'direct';
  const kind = stage === 'recorded' || stage === 'inferred' ? 'analysis' : 'repro';
  const running = a?.hypotheses.filter((h) => h.layer === stage) ?? [];
  const h = running.findIndex((x) => x.status === 'running');
  return {
    kind,
    stage,
    action: kind === 'analysis' ? (h >= 0 ? 'replay' : 'ask_brain') : null,
    attempt: f.status === 'repro_running' ? { index: Math.min(attemptsOfJob + 1, of), of } : null,
    hypothesis: h >= 0 ? { index: h + 1, of: running.length, summary: running[h]!.summary } : null,
    step: null,
  };
}

/** Order of the queued findings: priority first, then the oldest. */
function queueOrder(a: Finding, b: Finding): number {
  return (b.priority ?? 0) - (a.priority ?? 0) || a.reported_at.localeCompare(b.reported_at) || a.id.localeCompare(b.id);
}

export function fixturePipeline(
  data: { findings: Finding[]; jobs: Job[]; project: { id: string } },
  nowIso: string,
  attempts = 3,
): Pipeline {
  const open = data.findings.filter((f) => IN_PIPELINE.includes(f.status));
  const running = open.filter((f) => f.status !== 'repro_queued');
  const queued = open.filter((f) => f.status === 'repro_queued').sort(queueOrder);
  const jobOf = (f: Finding) =>
    data.jobs.filter((j) => j.finding_id === f.id && (j.status === 'queued' || ACTIVE.includes(j.status))).at(-1) ?? null;
  const entry = (f: Finding, position: number | null): PipelineFinding => {
    const job = jobOf(f);
    const done = f.repro_attempts.filter((x) => x.job_id === job?.id);
    const state = position !== null ? 'queued' : job?.agent_id ? 'running' : 'waiting';
    return {
      finding_id: f.id,
      title: f.title,
      severity: f.severity,
      status: f.status,
      priority: f.priority ?? 0,
      stage: fixtureStage(f, done.length, attempts),
      state,
      position,
      job_id: job?.id ?? null,
      agent_id: state === 'running' ? (job?.agent_id ?? null) : null,
      queued_at: job?.created_at ?? f.updated_at,
      started_at: job?.started_at ?? null,
      attempts: done.map((x, i) => ({ index: i + 1, outcome: x.outcome, reason: x.reason ?? null, ended_at: x.ended_at })),
      log: [],
    };
  };
  const otherJobs = data.jobs.filter((j) => !j.finding_id && (j.status === 'queued' || ACTIVE.includes(j.status)));
  const queuedJobs = otherJobs.filter((j) => j.status === 'queued');
  return {
    project_id: data.project.id,
    generated_at: nowIso,
    findings: [...running.map((f) => entry(f, null)), ...queued.map((f, i) => entry(f, i + 1))],
    jobs: otherJobs.map((j) => ({
      job_id: j.id,
      kind: j.kind,
      run_id: j.run_id,
      persona_id: j.persona_id,
      state: j.status === 'queued' ? 'queued' : j.agent_id ? 'running' : 'waiting',
      position: j.status === 'queued' ? queued.length + queuedJobs.indexOf(j) + 1 : null,
      agent_id: j.agent_id,
      created_at: j.created_at,
      started_at: j.started_at,
    })),
  };
}

/**
 * Apply a priority move to the fixture findings, the way control does: `next` puts the finding ahead of every queued
 * one, `up` / `down` swap it with its neighbour (renumbering the queued findings), `default` resets it to 0.
 */
export function applyFixturePriority(findings: Finding[], findingId: string, position: FindingPriorityRequest['position']): void {
  const f = findings.find((x) => x.id === findingId);
  if (!f) throw new Error(`finding ${findingId} not found`);
  const queued = findings.filter((x) => x.status === 'repro_queued').sort(queueOrder);
  if (typeof position === 'number') f.priority = position;
  else if (position === 'default') f.priority = 0;
  else if (position === 'next') f.priority = Math.max(0, ...queued.filter((x) => x.id !== f.id).map((x) => x.priority ?? 0)) + 1;
  else {
    const i = queued.indexOf(f);
    const j = position === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= queued.length) return;
    [queued[i], queued[j]] = [queued[j]!, queued[i]!];
    const floor = Math.min(...queued.map((x) => x.priority ?? 0));
    queued.forEach((x, k) => {
      x.priority = floor + queued.length - 1 - k;
    });
  }
}
