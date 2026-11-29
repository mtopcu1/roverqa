// Fixture mode: the pipeline (GET /projects/{id}/pipeline) derived from the sample data, and the finding priority
// moves (POST …/priority), so the Queue view works without control.
import type {
  Agent,
  Finding,
  FindingPriorityRequest,
  FindingSummary,
  Job,
  Pipeline,
  PipelineFinding,
  PipelineStage,
  ReproProgress,
} from '@roverqa/shared';

const ACTIVE: Job['status'][] = ['assigned', 'starting', 'running', 'paused', 'stopping'];
const IN_PIPELINE: Finding['status'][] = ['repro_queued', 'repro_running', 'reproduced'];

/** The stage a fixture finding is in, from its analysis (layered repro) or its last attempt. */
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

/** Order of the queued findings: priority first, then the oldest. */
function queueOrder(a: Finding, b: Finding): number {
  return (b.priority ?? 0) - (a.priority ?? 0) || a.reported_at.localeCompare(b.reported_at) || a.id.localeCompare(b.id);
}

export function fixturePipeline(
  data: { findings: Finding[]; jobs: Job[]; project: { id: string } },
  nowIso: string,
  attempts = 3,
  progress: ReadonlyMap<string, ReproProgress> = FIXTURE_PROGRESS,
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
      stage: fixtureStage(f, done.length, attempts, job ? (progress.get(job.id) ?? null) : null),
      state,
      position,
      job_id: job?.id ?? null,
      agent_id: state === 'running' ? (job?.agent_id ?? null) : null,
      queued_at: job?.created_at ?? f.updated_at,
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
