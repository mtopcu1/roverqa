// The repro cause analysis as findings of before stored it (docs/findings.md#shortest-repro-path): what the dashboard
// and the hypothesis-log export read off `Finding.repro_analysis`. Nothing writes one any more: a report is checked
// as a lead, and the checker's verdict is what a finding has.
import { z } from 'zod';
import { id, named } from './common.js';
import { type Finding, FindingStatus, type FindingSummary, ReproHypothesis, ReproLayer, ReproMetrics, Severity } from './model/findings.js';

/** One finding in the hypothesis-log export (`GET /projects/{project_id}/findings/repro-log`). */
export const ReproLogEntry = named(
  'ReproLogEntry',
  z.object({
    finding_id: id('finding'),
    title: z.string(),
    severity: Severity,
    status: FindingStatus,
    layer: ReproLayer.nullable(),
    verified: z.boolean(),
    flaky: z.boolean(),
    cause: z.string().nullable(),
    metrics: ReproMetrics,
    hypotheses: z.array(ReproHypothesis),
  }),
);
export type ReproLogEntry = z.infer<typeof ReproLogEntry>;

/** A finding's hypothesis-log export entry; null when it has no repro cause analysis. */
export function reproLogEntry(f: Finding): ReproLogEntry | null {
  const a = f.repro_analysis;
  if (!a) return null;
  return {
    finding_id: f.id,
    title: f.title,
    severity: f.severity,
    status: f.status,
    layer: a.layer,
    verified: a.verified,
    flaky: a.flaky,
    cause: a.cause,
    metrics: a.metrics,
    hypotheses: a.hypotheses,
  };
}

/**
 * Where a finding stands in the repro cause analysis, for badges and filters: the winning layer when done,
 * `analysing` while queued or running, `not_analysed` for a confirmed or filed finding without an analysis (or whose
 * analysis gave up with an error), null for findings the analysis doesn't apply to (not confirmed yet, rejected, ...).
 */
export type ReproLayerState = ReproLayer | 'analysing' | 'not_analysed';
export const REPRO_STATE_UI: Record<'analysing' | 'not_analysed', { label: string }> = {
  analysing: { label: 'Finding the shortest path' },
  not_analysed: { label: 'Not analysed yet' },
};
export function reproLayerState(f: Pick<FindingSummary, 'status' | 'repro_analysis'>): ReproLayerState | null {
  const a = f.repro_analysis;
  if (a?.status === 'done' && a.layer) return a.layer;
  if (a && (a.status === 'queued' || a.status === 'running')) return 'analysing';
  return f.status === 'confirmed' || f.status === 'filed' ? 'not_analysed' : null;
}
