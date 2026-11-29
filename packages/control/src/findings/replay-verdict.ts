// The verdict of one replay round, from its attempts' outcomes (pure; used by the repro layers and the findings flow).
import type { ReproAttemptOutcome, ReproHypothesis, ReproResponse } from '@roverqa/shared';

export interface AttemptResult {
  outcome: ReproAttemptOutcome | null;
  reason: string | null;
  /** The trigger's measured response (timing findings and second-click suspects). */
  response?: ReproResponse | null;
}

export interface ReplayVerdict {
  /** reproduced: ≥ need reproduced (confirms); partial: some but fewer; inconclusive: no attempt reached the trigger. */
  status: Extract<ReproHypothesis['status'], 'reproduced' | 'partial' | 'not_reproduced' | 'inconclusive' | 'error'>;
  /** Finished attempts (errors excluded). */
  attempts: number;
  reproduced: number;
  /** Attempts that reached the trigger (reproduced or not): the only ones that say something about the bug. */
  reached: number;
  /** Every reached attempt reproduced: the path is verified, not flaky. */
  verified: boolean;
  /** inconclusive: the most common reason no attempt reached the trigger. */
  reason: string | null;
}

/** The most common non-empty reason (first seen wins a tie). */
export function commonReason(reasons: readonly (string | null | undefined)[]): string | null {
  const n = new Map<string, number>();
  for (const r of reasons) if (r?.trim()) n.set(r.trim(), (n.get(r.trim()) ?? 0) + 1);
  let best: string | null = null;
  for (const [r, c] of n) if (best === null || c > n.get(best)!) best = r;
  return best;
}

/**
 * Verdict of one replay round. Errors (crash, stop) say nothing and don't count; `inconclusive` and the legacy
 * `path_failed` attempts never reached the trigger and don't count either. `need` reproduced attempts confirm.
 */
export function replayVerdict(results: readonly AttemptResult[], need: number): ReplayVerdict {
  const done = results.filter((r) => r.outcome !== null && r.outcome !== 'error');
  const reproduced = done.filter((r) => r.outcome === 'reproduced').length;
  const reached = reproduced + done.filter((r) => r.outcome === 'not_reproduced').length;
  const base = { attempts: done.length, reproduced, reached, verified: reached > 0 && reproduced === reached, reason: null };
  if (done.length === 0) return { ...base, status: 'error', verified: false };
  if (reached === 0)
    return {
      ...base,
      status: 'inconclusive',
      verified: false,
      reason: commonReason(done.map((r) => r.reason)) ?? 'the path never reached the trigger',
    };
  if (reproduced >= Math.max(1, need)) return { ...base, status: 'reproduced' };
  if (reproduced > 0) return { ...base, status: 'partial', verified: false };
  return { ...base, status: 'not_reproduced', verified: false };
}

/** "2/3 attempts reproduced" (+ how many never reached the trigger). */
export function verdictLine(v: ReplayVerdict): string {
  const missed = v.attempts - v.reached;
  return `${v.reproduced}/${v.attempts} attempts reproduced${missed ? `, ${missed} did not reach the trigger` : ''}`;
}
