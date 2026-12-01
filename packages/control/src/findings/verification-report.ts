// The verification report (docs/reference/findings.md#verification-boundary): one reading of a finding's
// verification that every view shows. The issue (github/filer.ts), its labels and the repro PDF read it instead of
// recounting attempts or picking a path each by its own rule. VerificationEngine.report returns it; this is the
// default reading, from the finding as stored.
import { type Finding, fullPath, type ReproAnalysis, type ReproAttempt, type ReproStep } from '@roverqa/shared';
import { trimToStateChanges } from './repro-plan.js';

export interface VerificationReport {
  /** The finished attempts of the round that confirmed the finding (or, when none reproduced, of the last round). */
  attempts: ReproAttempt[];
  /** How many of `attempts` reproduced. */
  reproduced: number;
  /**
   * The one path every view shows: the verified short path of the cause analysis when there is one no longer than
   * the recording, else the recorded path without the steps that changed nothing (decision F16).
   */
  path: ReproStep[];
  /** True when `path` is the analysis' short path. */
  short: boolean;
  /** For a recorded `path`: the index of each of its steps in `repro_path` (live screenshots are indexed by it). */
  recorded: number[] | null;
  /** Everything Rover did up to the trigger, when it is not `path` itself. */
  fullPath: ReproStep[] | null;
  analysis: ReproAnalysis | null;
}

/**
 * The round that decided the verdict: a verification round is one repro job, so the finished attempts of the job of
 * the last reproduced attempt, else of the last finished attempt. Earlier rounds (retries) are history, not the verdict.
 */
export function confirmingRound(attempts: readonly ReproAttempt[]): ReproAttempt[] {
  const done = attempts.filter((a) => a.outcome !== null);
  const decided = done.findLast((a) => a.outcome === 'reproduced') ?? done.at(-1);
  return decided ? done.filter((a) => a.job_id === decided.job_id) : [];
}

const sameSteps = (x: readonly ReproStep[], y: readonly ReproStep[]) =>
  x.length === y.length && x.every((s, i) => s.instruction === y[i]?.instruction && !!s.trigger === !!y[i]?.trigger);

export function verificationReport(f: Pick<Finding, 'repro_attempts' | 'repro_path' | 'repro_analysis'>): VerificationReport {
  const attempts = confirmingRound(f.repro_attempts);
  const trimmed = trimToStateChanges(f.repro_path);
  const a = f.repro_analysis;
  const short =
    a?.status === 'done' &&
    a.layer &&
    a.layer !== 'unexplained' &&
    a.verified &&
    a.short_path.length > 0 &&
    a.short_path.length <= trimmed.length
      ? a.short_path
      : null;
  const path = short ?? trimmed;
  const full = fullPath(f);
  return {
    attempts,
    reproduced: attempts.filter((x) => x.outcome === 'reproduced').length,
    path,
    short: short !== null,
    // trimToStateChanges keeps the step objects it does not drop.
    recorded: short ? null : trimmed.map((s) => f.repro_path.indexOf(s)),
    fullPath: full.length && !sameSteps(full, path) ? full : null,
    analysis: a ?? null,
  };
}
