// Slow response and no reaction (docs/findings.md#slow-response-and-no-reaction): what the repro measures, when a
// replay round confirms, and what dedupes. Self-contained so the repro pipeline in flow.ts calls in with one line each.
import { type Finding, findingKind, type JobAssignment, type SuspectReport } from '@roverqa/shared';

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
 * TIMING_CONFIRM_MIN for slow response and no reaction, which a single slow network moment could otherwise confirm.
 */
export function confirmNeed(f: Pick<Finding, 'kind'>, policyMin: number, replays: number): number {
  const need = Math.min(policyMin, replays);
  return findingKind(f) === 'bug' ? need : Math.max(TIMING_CONFIRM_MIN, need);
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
