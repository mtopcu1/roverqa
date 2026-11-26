// Slow response and no reaction (docs/findings.md#slow-response-and-no-reaction): what the repro measures, when a
// replay round confirms, and what dedupes. Self-contained so the repro pipeline in flow.ts calls in with one line each.
import { type Finding, findingKind, type JobAssignment, type ReproResponse, type SuspectReport } from '@roverqa/shared';

type ResponseCheck = NonNullable<NonNullable<JobAssignment['repro']>['response_check']>;

/** Replays that must show the slow response (or no reaction) again before the finding is confirmed: 2 of 3. */
export const TIMING_CONFIRM_MIN = 2;

/**
 * What the repro measures on the trigger. Slow response and no reaction are decided by time alone; a "second click"
 * bug (the app ignored the first click for the grace period) waits like discovery did, then asks the symptom question.
 * null = the usual settle and symptom question.
 */
export function responseCheck(f: Pick<Finding, 'kind' | 'timing'>): ResponseCheck | null {
  const d = f.timing?.discovery;
  if (!d) return null;
  const kind = findingKind(f);
  const check = kind === 'bug' ? (d.reaction === 'second_click' ? 'first_click' : null) : kind;
  if (!check) return null;
  return { kind: check, grace_ms: d.grace_ms, check_ms: d.check_ms, slow_response_ms: d.slow_response_ms };
}

/**
 * Reproduced replays a round needs to confirm: the policy minimum (capped at the replays run) for bugs, and at least
 * TIMING_CONFIRM_MIN for everything decided by measuring (slow response, no reaction, second-click suspects), which a
 * single slow moment on a loaded machine could otherwise confirm. Every replay runs on a fresh app.
 */
export function confirmNeed(f: Pick<Finding, 'kind' | 'timing'>, policyMin: number, replays: number): number {
  const need = Math.min(policyMin, replays);
  return findingKind(f) !== 'bug' || responseCheck(f) ? Math.max(TIMING_CONFIRM_MIN, need) : need;
}

/**
 * Does one replay's measurement show what discovery measured? `first_click`: the first click changed nothing within
 * the grace period and a second click did (a replay made by an agent that measured only the first click: that alone).
 * null = the replay measured nothing, or nothing it can be judged by (neither click changed anything).
 */
export function measurementReproduces(c: ResponseCheck, r: ReproResponse | null | undefined): boolean | null {
  if (!r) return null;
  if (c.kind === 'slow_response') return r.response_ms === null || r.response_ms >= c.slow_response_ms;
  if (c.kind === 'no_reaction') return r.response_ms === null;
  if (r.response_ms !== null) return false;
  return r.second_click_ms === null ? null : true;
}

export interface MeasuredResult {
  outcome: 'reproduced' | 'not_reproduced' | 'inconclusive' | 'path_failed' | 'error' | null;
  reason: string | null;
  response?: ReproResponse | null;
}

/**
 * The outcomes of a replay round of a finding decided by measuring: each attempt that measured the trigger counts by
 * its measurement, never by a symptom question. `disagree`: attempts whose recorded outcome (a symptom question on
 * the screen) said the opposite of their measurement; when the measurement doesn't confirm, those make the round
 * inconclusive rather than a reason to try more hypotheses.
 */
export function measuredOutcomes<R extends MeasuredResult>(
  f: Pick<Finding, 'kind' | 'timing'>,
  results: readonly R[],
): { results: R[]; disagree: number } {
  const c = responseCheck(f);
  if (!c) return { results: [...results], disagree: 0 };
  let disagree = 0;
  const out = results.map((r) => {
    if (r.outcome !== 'reproduced' && r.outcome !== 'not_reproduced') return r;
    const m = measurementReproduces(c, r.response);
    if (m === null) return r;
    const outcome = m ? 'reproduced' : 'not_reproduced';
    if (outcome !== r.outcome) disagree++;
    return { ...r, outcome };
  });
  return { results: out, disagree };
}

/** Why a round whose measurement and symptom check disagreed is inconclusive. */
export function disagreeReason(disagree: number): string {
  return `the measured response and the symptom check disagreed in ${disagree} replay${disagree === 1 ? '' : 's'}`;
}

/**
 * The text a timing finding is deduped by: its kind and the element, so every slow control on one screen is its own
 * finding (the measured time differs between reports and is not part of it). null = dedupe by the symptom text.
 */
export function timingDedupeText(s: Pick<SuspectReport, 'kind' | 'timing'>): string | null {
  const kind = findingKind(s);
  if (kind === 'bug' || !s.timing) return null;
  return `${kind} ${s.timing.element}`;
}

/** "1.8 s" (one decimal) for a time in ms; "no change" for null. */
export function seconds(ms: number | null | undefined): string {
  return ms == null ? 'no change' : `${(ms / 1000).toFixed(1)} s`;
}
