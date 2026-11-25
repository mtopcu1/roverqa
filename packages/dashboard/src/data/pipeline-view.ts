// The Queue view and the Live feed's Watch live header: optimistic queue moves and the texts they show.
// The stage and status texts themselves come from @roverqa/shared (stageText, statusLine), so the Queue view, the
// finding list, the finding page and the Live feed header say the same thing.
import { type FindingPriorityRequest, type Pipeline, type PipelineAttempt, type PipelineFinding, stageName } from '@roverqa/shared';
import type { Tone } from './derive.js';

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
  return `Attempt ${a.index}: ${outcome}${a.reason ? `: ${a.reason}` : ''}`;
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
