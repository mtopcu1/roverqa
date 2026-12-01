// The Queue view and the Live feed's Watch live header: optimistic queue moves and the texts they show.
// The stage and status texts themselves come from @roverqa/shared (stageText, statusLine), so the Queue view, the
// finding list, the finding page and the Live feed header say the same thing.
import {
  type FindingPriorityRequest,
  type FindingSummary,
  type Pipeline,
  type PipelineAttempt,
  type PipelineFinding,
  type ReproLayer,
  stageName,
  statusLine,
} from '@roverqa/shared';
import { FINDING_UI, findingReason, type Tone } from './derive.js';
import { plainWording } from './verification-wording.js';

/** The queued findings in queue order. */
export const queuedFindings = (p: Pipeline): PipelineFinding[] =>
  p.findings.filter((f) => f.state === 'queued').sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

/** Everything that is not waiting in the queue: running, handed to an agent, or on control. */
export const activeFindings = (p: Pipeline): PipelineFinding[] => p.findings.filter((f) => f.state !== 'queued');

/**
 * Apply a queue move locally, before control answers (the Queue view's optimistic update). `next` puts the finding
 * first, `up` / `down` swap it with its neighbour; positions are renumbered 1…n. `default` and numbers are left to
 * control (they can move a finding anywhere), so they return the pipeline unchanged.
 */
export function moveInPipeline(p: Pipeline, findingId: string, position: FindingPriorityRequest['position']): Pipeline {
  const queued = queuedFindings(p);
  const i = queued.findIndex((f) => f.finding_id === findingId);
  if (i < 0 || typeof position === 'number' || position === 'default') return p;
  const order = [...queued];
  if (position === 'next') order.unshift(...order.splice(i, 1));
  else {
    const j = position === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= order.length) return p;
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const top = Math.max(0, ...queued.map((f) => f.priority));
  const renumbered = order.map((f, k) => ({ ...f, position: k + 1, priority: k === 0 && position === 'next' ? top + 1 : f.priority }));
  return { ...p, findings: [...activeFindings(p), ...renumbered] };
}

/** "Attempt 2: not reproduced: symptom not seen". */
export function attemptText(a: PipelineAttempt): string {
  const outcome = a.outcome ? a.outcome.replace(/_/g, ' ') : 'running';
  return `Attempt ${a.index}: ${outcome}${a.reason ? `: ${plainWording(a.reason)}` : ''}`;
}

/** Badge tone per attempt outcome. `inconclusive` (no attempt reached the trigger) is a warning, not a verdict. */
export function attemptTone(a: PipelineAttempt): Tone {
  switch (a.outcome) {
    case 'reproduced':
      return 'accent';
    case 'not_reproduced':
      return 'neutral';
    case 'inconclusive':
    case 'path_failed':
      return 'warn';
    case 'error':
      return 'danger';
    default:
      return 'info';
  }
}

/** The Live feed chip of an agent on a repro job: "Repro · layer 1" instead of a bare "Repro job". */
export function reproChipLabel(entry: PipelineFinding | null): string {
  if (!entry) return 'Repro';
  const where = stageName(entry.stage.stage);
  return entry.stage.kind === 'analysis' ? `Analysing${where ? ` · ${where}` : ''}` : `Repro${where ? ` · ${where}` : ''}`;
}

/** The pipeline entry an agent works on, if any. */
export const entryOfAgent = (p: Pipeline | undefined, agentId: string | null): PipelineFinding | null =>
  (agentId && p?.findings.find((f) => f.agent_id === agentId)) || null;

/** What the status line says about the repro path once the analysis is done. */
const LAYER_LINE: Record<ReproLayer, string> = {
  direct: 'direct path · layer 1',
  recorded: 'direct path · layer 2, recorded cause',
  inferred: 'direct path · layer 3, inferred cause',
  unexplained: 'cause not found',
};

/**
 * The one status line every finding shows (finding list, finding page, Flows lane, Queue view). While the finding is
 * in the pipeline it is the pipeline's line ("Repro · layer 1 · attempt 2/3 · running on agent-1"); otherwise it is
 * built from the finding: its status, its issue and where its direct path stands ("Confirmed · direct path · layer
 * 2, recorded cause", "Filed · issue #12 · cause not found", "Confirmed · direct path not computed yet").
 */
export function findingStatusLine(
  f: Pick<FindingSummary, 'status' | 'repro_attempts' | 'history' | 'gate' | 'repro_analysis' | 'issue' | 'inconclusive_reason'>,
  entry: PipelineFinding | null,
  agentName?: (id: string) => string,
): string {
  if (entry) return statusLine(entry, agentName);
  const a = f.repro_analysis;
  const parts = [FINDING_UI[f.status].label];
  if (f.issue) parts.push(`issue #${f.issue.number}`);
  if (a?.status === 'queued' || a?.status === 'running') parts.push('finding the direct path');
  else if (a?.status === 'done' && a.layer) parts.push(LAYER_LINE[a.layer]);
  else if (a?.status === 'error') parts.push('direct path analysis failed');
  else if (f.status === 'confirmed' || f.status === 'filed') parts.push('direct path not computed yet');
  else return findingReason(f) ?? parts.join(' · ');
  return parts.join(' · ');
}

/** The pipeline entry of a finding, if it is running or queued. */
export const entryOfFinding = (p: Pipeline | undefined, findingId: string): PipelineFinding | null =>
  p?.findings.find((f) => f.finding_id === findingId) ?? null;
