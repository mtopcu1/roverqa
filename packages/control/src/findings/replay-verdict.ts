// The verdict of one replay round, from its attempts' outcomes (pure; used by the repro layers and the findings flow).
import type { ReproAttemptOutcome, ReproHypothesis, ReproResponse } from '@roverqa/shared';

export interface AttemptResult {
  outcome: ReproAttemptOutcome | null;
  reason: string | null;
  /** The trigger's measured response (timing findings and second-click suspects). */
  response?: ReproResponse | null;
}

export interface ReplayVerdict {
  /**
   * reproduced: ≥ need reproduced and none without the symptom (confirms); not_reproduced: ≥ need without it and none
   * with it; partial: some reproduced, not confirmed; inconclusive: too few attempts reached the trigger to say.
   */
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

/** What the attempts of a check add up to. `could_not_check`: neither side has what it needs. */
export type VerdictFold = 'reproduced' | 'not_reproduced' | 'flaky' | 'could_not_check';

/**
 * The one verdict rule, the same for both sides: `need` attempts that showed the symptom and none that reached the
 * trigger without it is reproduced; `need` attempts without it and none with it is not reproduced, once the last
 * strategy is done; at least one of each is flaky. Anything else cannot be told. An attempt that says nothing (it
 * never reached the trigger, its check gave no answer) is in neither count.
 */
export function foldVerdict(violated: number, clear: number, need: number, lastStrategyDone = true): VerdictFold {
  const n = Math.max(1, need);
  if (violated >= 1 && clear >= 1) return 'flaky';
  if (violated >= n) return 'reproduced';
  if (clear >= n && lastStrategyDone) return 'not_reproduced';
  return 'could_not_check';
}

/**
 * Verdict of one replay round. Errors (crash, stop) say nothing and don't count; `inconclusive` and the legacy
 * `path_failed` attempts never reached the trigger and don't count either. The counts are folded by `foldVerdict`:
 * `need` reproduced attempts and none without the symptom confirm, `need` attempts without it and none with it is
 * not reproduced, both kinds is partial. Fewer than `need` on one side alone decides nothing: partial while an attempt
 * reproduced (the path stays a candidate), else inconclusive.
 */
export function replayVerdict(results: readonly AttemptResult[], need: number): ReplayVerdict {
  const done = results.filter((r) => r.outcome !== null && r.outcome !== 'error');
  const reproduced = done.filter((r) => r.outcome === 'reproduced').length;
  const clear = done.filter((r) => r.outcome === 'not_reproduced').length;
  const reached = reproduced + clear;
  const base = { attempts: done.length, reproduced, reached, verified: reached > 0 && reproduced === reached, reason: null };
  if (done.length === 0) return { ...base, status: 'error', verified: false };
  if (reached === 0)
    return {
      ...base,
      status: 'inconclusive',
      verified: false,
      reason: commonReason(done.map((r) => r.reason)) ?? 'the path never reached the trigger',
    };
  const fold = foldVerdict(reproduced, clear, need);
  if (fold === 'reproduced') return { ...base, status: 'reproduced' };
  if (fold === 'not_reproduced') return { ...base, status: 'not_reproduced', verified: false };
  if (reproduced > 0) return { ...base, status: 'partial', verified: false };
  return {
    ...base,
    status: 'inconclusive',
    verified: false,
    reason: `${clear} of the ${Math.max(1, need)} attempts needed reached the trigger without the symptom`,
  };
}

/** "2/3 attempts reproduced" (+ how many never reached the trigger). */
export function verdictLine(v: ReplayVerdict): string {
  const missed = v.attempts - v.reached;
  return `${v.reproduced}/${v.attempts} attempts reproduced${missed ? `, ${missed} did not reach the trigger` : ''}`;
}

/**
 * The fold of a verification no single path confirmed, over every attempt of it, with the note of its end. Seen as
 * often as a confirmation needs over several paths and never missed: reproduced all the same. Mixed: the best path
 * (`best`, with `bestReproduced` attempts) and why it did not confirm: another attempt got there without the symptom,
 * or there were too few.
 */
export function unconfirmed(
  reproduced: number,
  clear: number,
  need: number,
  best: string,
  bestReproduced: number,
): { fold: VerdictFold; summary: string } {
  const fold = foldVerdict(reproduced, clear, need);
  if (fold === 'reproduced')
    return { fold, summary: `${reproduced} attempts reproduced over several paths; none that reached the trigger was without the symptom` };
  const why = bestReproduced >= need ? 'not every attempt that reached the trigger showed it' : 'fewer than needed';
  return { fold, summary: `${best} attempts reproduced (${why})` };
}
