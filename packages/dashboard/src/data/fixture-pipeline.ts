// Fixture mode: the pipeline (GET /projects/{id}/pipeline) derived from the sample data, and the finding priority
// moves (POST …/priority), so the Queue view works without control.
import {
  type Agent,
  type Finding,
  type FindingPriorityRequest,
  type FindingSummary,
  type Job,
  type Pipeline,
  type PipelineFinding,
  type PipelineStage,
  type PipelineState,
  queueOrder,
  type ReproProgress,
} from '@roverqa/shared';
import { ApiRequestError } from './api.js';

// The rules below are control's PipelineView (control/src/findings/pipeline.ts); test/fixture-rules.test.ts holds the
// fixture to them. Only the stage of a finding with a job is the fixture's own, since the sample has no layer jobs.
const OPEN: Job['status'][] = ['queued', 'assigned', 'starting', 'running', 'paused', 'stopping'];
/** Finding statuses control works on without an agent: triage right after a report or a repro. */
const CONTROL_SIDE: Finding['status'][] = ['suspect', 'reproduced'];
const IN_REPRO: Finding['status'][] = ['repro_queued', 'repro_running'];
const RANK: Record<PipelineState, number> = { running: 0, control: 1, waiting: 2, queued: 3 };

const blank = (kind: PipelineStage['kind'], stage: PipelineStage['stage']): PipelineStage => ({
  kind,
  stage,
  action: null,
  attempt: null,
  hypothesis: null,
  step: null,
});

/** The stage of a finding with no open job, as control says it. */
function idleStage(f: Finding): PipelineStage {
  if (CONTROL_SIDE.includes(f.status)) return blank('triage', null);
  const a = f.repro_analysis;
  if (a && (a.status === 'queued' || a.status === 'running')) return blank('analysis', a.stage);
  return blank('repro', IN_REPRO.includes(f.status) ? 'full' : null);
}

/** The stage a fixture finding's job is in, from its analysis (layered repro) or its last attempt. */
function fixtureStage(f: Finding, attemptsOfJob: number, of: number, progress: ReproProgress | null = null): PipelineStage {
  const a = f.repro_analysis;
  const stage = a?.status === 'running' ? a.stage : 'direct';
  const kind = stage === 'recorded' || stage === 'inferred' ? 'analysis' : 'repro';
  const running = a?.hypotheses.filter((h) => h.layer === stage) ?? [];
  const h = running.findIndex((x) => x.status === 'running');
  return {
    kind,
    stage,
    action: kind === 'analysis' ? (h >= 0 ? 'replay' : 'ask_brain') : null,
    attempt: f.status === 'repro_running' ? { index: Math.min((progress?.attempt ?? attemptsOfJob) + 1, of), of } : null,
    hypothesis: h >= 0 ? { index: h + 1, of: running.length, summary: running[h]!.summary } : null,
    step:
      progress && progress.step !== null && progress.steps > 0
        ? { index: progress.step + 1, of: progress.steps, expected_screen: progress.expected_screen, phase: progress.phase }
        : null,
  };
}

const jobState = (j: Job): PipelineState =>
  j.status === 'queued' ? 'queued' : j.agent_id && j.status !== 'assigned' ? 'running' : 'waiting';

/** The open jobs, the queued ones in queue order with their positions, and each finding's current job. */
function openJobs(jobs: Job[]) {
  const open = jobs.filter((j) => OPEN.includes(j.status));
  const queued = open.filter((j) => j.status === 'queued').sort(queueOrder);
  const position = new Map(queued.map((j, i) => [j.id, i + 1]));
  // An active job wins over a queued one; the first in queue order otherwise.
  const current = new Map<string, Job>();
  for (const j of [...open.filter((x) => x.status !== 'queued'), ...queued]) {
    if (j.finding_id && !current.has(j.finding_id)) current.set(j.finding_id, j);
  }
  return { open, queued, position, current };
}

export function fixturePipeline(
  data: { findings: Finding[]; jobs: Job[]; project: { id: string } },
  nowIso: string,
  attempts = 3,
  progress: ReadonlyMap<string, ReproProgress> = FIXTURE_PROGRESS,
): Pipeline {
  const { open, position, current } = openJobs(data.jobs);
  const entry = (f: Finding): PipelineFinding => {
    const job = current.get(f.id) ?? null;
    const done = job ? f.repro_attempts.filter((x) => x.job_id === job.id) : [];
    const state: PipelineState = job ? jobState(job) : CONTROL_SIDE.includes(f.status) ? 'control' : 'waiting';
    return {
      finding_id: f.id,
      title: f.title,
      severity: f.severity,
      status: f.status,
      priority: f.priority ?? 0,
      stage: job ? fixtureStage(f, done.length, attempts, progress.get(job.id) ?? null) : idleStage(f),
      state,
      position: job ? (position.get(job.id) ?? null) : null,
      job_id: job?.id ?? null,
      agent_id: state === 'running' || state === 'waiting' ? (job?.agent_id ?? null) : null,
      queued_at: job?.created_at ?? null,
      started_at: job?.started_at ?? null,
      attempts: done
        .filter((x) => x.ended_at)
        .map((x, i) => ({ index: i + 1, outcome: x.outcome, reason: x.reason ?? x.note ?? null, ended_at: x.ended_at })),
      log: f.history.slice(-20).map((h) => ({
        at: h.at,
        text: h.from === h.to && h.note ? h.note : `${h.from ? `${h.from} → ` : ''}${h.to}${h.note ? `: ${h.note}` : ''}`,
      })),
    };
  };
  const findings = data.findings
    .filter((f) => current.has(f.id) || CONTROL_SIDE.includes(f.status) || IN_REPRO.includes(f.status))
    .map(entry)
    .sort(
      (a, b) =>
        RANK[a.state] - RANK[b.state] ||
        (a.position ?? 0) - (b.position ?? 0) ||
        (a.started_at ?? a.queued_at ?? '').localeCompare(b.started_at ?? b.queued_at ?? '') ||
        a.finding_id.localeCompare(b.finding_id),
    );
  const jobs = open
    .filter((j) => !j.finding_id)
    .map((j) => ({
      job_id: j.id,
      kind: j.kind,
      run_id: j.run_id,
      persona_id: j.persona_id,
      state: jobState(j),
      position: position.get(j.id) ?? null,
      agent_id: j.agent_id,
      created_at: j.created_at,
      started_at: j.started_at,
    }))
    .sort((a, b) => RANK[a.state] - RANK[b.state] || (a.position ?? 0) - (b.position ?? 0) || a.created_at.localeCompare(b.created_at));
  return { project_id: data.project.id, generated_at: nowIso, findings, jobs };
}

/**
 * Apply a priority move the way control does: `next` puts the finding one above the highest queued priority, `up` /
 * `down` swap it with the queued finding before / after it (renumbering the queued findings so the order sticks; a
 * finding with no queued job is a conflict), `default` resets it to 0. The findings' queued jobs follow.
 */
export function applyFixturePriority(
  data: { findings: Finding[]; jobs: Job[] },
  findingId: string,
  position: FindingPriorityRequest['position'],
): void {
  const set = new Map<string, number>();
  if (typeof position === 'number') set.set(findingId, position);
  else if (position === 'default') set.set(findingId, 0);
  else {
    const order = [...new Set(openJobs(data.jobs).queued.flatMap((j) => j.finding_id ?? []))].map((id) => ({
      id,
      priority: data.findings.find((f) => f.id === id)?.priority ?? 0,
    }));
    if (position === 'next') set.set(findingId, Math.max(0, ...order.filter((x) => x.id !== findingId).map((x) => x.priority)) + 1);
    else {
      const i = order.findIndex((x) => x.id === findingId);
      if (i < 0) throw new ApiRequestError(409, 'conflict', `finding ${findingId} has no queued job to move ${position}`);
      const j = position === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= order.length) return;
      [order[i], order[j]] = [order[j]!, order[i]!];
      const floor = Math.min(...order.map((x) => x.priority));
      for (const [k, x] of order.entries()) set.set(x.id, floor + order.length - 1 - k);
    }
  }
  for (const [id, p] of set) {
    const f = data.findings.find((x) => x.id === id);
    if (f) f.priority = p;
    for (const j of data.jobs) if (j.finding_id === id && j.status === 'queued') j.priority = p;
  }
}

// ------------------------------------------------------------------------------------------------ queue demo

/** Live progress of the fixture's running repro job (what an agent's `repro.progress` would say). */
const FIXTURE_PROGRESS = new Map<string, ReproProgress>();

export const QUEUE_DEMO = {
  agent: 'agt_repro1',
  running: 'fnd_tbq001',
  queued: ['fnd_tbq002', 'fnd_tbq003', 'fnd_tbq004'],
} as const;

const DEMO: { id: string; from: string; title: string; severity: Finding['severity']; screen: string }[] = [
  { id: QUEUE_DEMO.running, from: 'fnd_tb0002', title: 'The Done filter says "Showing 1–9 of 8"', severity: 'S3', screen: 'scr_tasks' },
  {
    id: 'fnd_tbq002',
    from: 'fnd_tb0002',
    title: '"View all tasks" on a task detail page opens "Page not found"',
    severity: 'S2',
    screen: 'scr_taskdetail',
  },
  {
    id: 'fnd_tbq003',
    from: 'fnd_tb0003',
    title: 'Escape on the Invite dialog leaves the backdrop',
    severity: 'S3',
    screen: 'scr_memberinvite',
  },
  {
    id: 'fnd_tbq004',
    from: 'fnd_tb0003',
    title: 'The Members page loses the search text after an invite',
    severity: 'S4',
    screen: 'scr_members',
  },
];

/**
 * Fixture mode: a pipeline to look at. One finding is in its layer-1 repro on a repro agent (attempt 2 of 3, replaying
 * step 2), three more wait in the queue. Built from sample findings (evidence, path) with new ids, titles and times.
 */
export function addQueueDemo(data: { findings: Finding[]; jobs: Job[]; agents: Agent[]; project: { id: string } }, nowMs: number): void {
  if (data.findings.some((f) => f.id === QUEUE_DEMO.running)) return;
  const at = (minutesAgo: number) => new Date(nowMs - minutesAgo * 60_000).toISOString();
  DEMO.forEach((d, i) => {
    const src = data.findings.find((f) => f.id === d.from);
    if (!src) return;
    const running = d.id === QUEUE_DEMO.running;
    const jobId = `job_reproq${i + 1}`;
    const reported = at(30 - i * 5);
    const queuedAt = at(20 - i * 4);
    const f: Finding = {
      ...structuredClone(src),
      id: d.id,
      status: running ? 'repro_running' : 'repro_queued',
      title: d.title,
      severity: d.severity,
      actual: d.title,
      screen_id: d.screen,
      reported_at: reported,
      dedupe_key: `00000000000000a${i}`,
      duplicate_of: null,
      occurrences: 1,
      issue: null,
      repro_attempts: running
        ? [
            {
              id: 'rep_tbq0001',
              job_id: jobId,
              started_at: at(3),
              ended_at: at(2),
              outcome: 'reproduced',
              failed_at_step: null,
              vision_check: null,
              index: 0,
              mode: 'replay',
              note: 'symptom seen after the trigger',
            },
          ]
        : [],
      history: [
        { at: reported, from: null, to: 'suspect', actor: 'agent', note: 'reported by the agent' },
        { at: queuedAt, from: 'suspect', to: 'repro_queued', actor: 'control', note: 'gate passed; no known limit' },
        ...(running
          ? [
              {
                at: at(3),
                from: 'repro_queued' as const,
                to: 'repro_running' as const,
                actor: 'control' as const,
                note: `repro job ${jobId} started`,
              },
            ]
          : []),
      ],
      updated_at: running ? at(2) : queuedAt,
      priority: 0,
    };
    delete f.repro_analysis;
    data.findings.push(f);
    data.jobs.push({
      id: jobId,
      project_id: data.project.id,
      run_id: null,
      kind: 'repro',
      persona_id: 'per_explorer',
      mode: null,
      finding_id: d.id,
      agent_id: running ? QUEUE_DEMO.agent : null,
      status: running ? 'running' : 'queued',
      created_at: queuedAt,
      started_at: running ? at(3) : null,
      ended_at: null,
      outcome_summary: null,
    });
    if (running) {
      const path = f.repro_path;
      FIXTURE_PROGRESS.set(jobId, {
        job_id: jobId,
        finding_id: d.id,
        attempt: 1,
        attempts: 3,
        phase: 'replay',
        step: 1,
        steps: path.length,
        expected_screen: 'Tasks › List',
      });
    }
  });
  data.agents.push({
    id: QUEUE_DEMO.agent,
    name: 'repro-agent-1',
    platform: 'linux-container',
    version: '0.1.0',
    status: 'busy',
    current_job_id: 'job_reproq1',
    last_heartbeat_at: at(0),
    created_at: at(4),
  } as Agent);
}

/** The agent that reported a fixture finding: reported step → job → agent, as control joins it for listFindings. */
export function fixtureReporter(
  data: { steps: { id: string; job_id: string }[]; jobs: Job[]; agents: Agent[] },
  f: Finding,
): FindingSummary['reported_by'] {
  const jobId = data.steps.find((s) => s.id === f.reported_step_id)?.job_id;
  const agentId = data.jobs.find((j) => j.id === jobId)?.agent_id;
  const agent = data.agents.find((a) => a.id === agentId);
  return agent ? { id: agent.id, name: agent.name } : null;
}
