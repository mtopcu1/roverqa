// Slow response and no reaction (docs/findings.md#slow-response-and-no-reaction): what the repro measures, when a
// replay round confirms, and what dedupes. Self-contained so the repro pipeline in flow.ts calls in with one line each.
import { type Finding, findingKind, type JobAssignment, type ReproResponse, type SuspectReport } from '@roverqa/shared';

type ResponseCheck = NonNullable<NonNullable<JobAssignment['repro']>['response_check']>;

/** Replays that must show the slow response (or no reaction) again before the finding is confirmed: 2 of 3. */
export const TIMING_CONFIRM_MIN = 2;

/**
 * What the repro measures on the trigger: slow response, no reaction, and a "second click" bug (the app ignored the
 * first click for the grace period; the replay clicks the re-located element again). The agent decides each replay by
 * the measurement with proof of the target and a vision check; `maxHostLoad`: above it a reproduction doesn't count.
 * null = the usual settle and symptom question.
 */
export function responseCheck(f: Pick<Finding, 'kind' | 'timing'>, maxHostLoad?: number): ResponseCheck | null {
  const d = f.timing?.discovery;
  if (!d) return null;
  const kind = findingKind(f);
  const check = kind === 'bug' ? (d.reaction === 'second_click' ? 'first_click' : null) : kind;
  if (!check) return null;
  return {
    kind: check,
    grace_ms: d.grace_ms,
    check_ms: d.check_ms,
    slow_response_ms: d.slow_response_ms,
    ...(maxHostLoad !== undefined ? { max_host_load: maxHostLoad } : {}),
  };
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

export interface MeasuredResult {
  outcome: 'reproduced' | 'not_reproduced' | 'inconclusive' | 'path_failed' | 'error' | null;
  reason: string | null;
  response?: ReproResponse | null;
}

/**
 * Replays recorded before `response.host_busy` existed carry the busy signal only in their reason text
 * (agent/src/repro/runner.ts `hostBusy`).
 */
const LEGACY_HOST_BUSY = /^host busy\b/;

/** Did the agent not count this replay because the host was busy? The flag decides; old replays have only the text. */
function hostWasBusy(r: MeasuredResult): boolean {
  return r.response?.host_busy ?? LEGACY_HOST_BUSY.test(r.reason ?? '');
}

/**
 * What a replay round of a measured finding says beyond its outcomes. The agent decides each replay (the measurement
 * counts only with proof of the target and its vision check, docs/findings.md#slow-response-and-no-reaction).
 * `conflicts`: replays where the measurement and the vision check of that same replay disagreed. `busy`: replays
 * that reproduced on a busy host and were not counted.
 */
export function roundSignals(results: readonly MeasuredResult[]): { conflicts: number; busy: number } {
  return {
    conflicts: results.filter((r) => r.outcome === 'inconclusive' && !!r.response?.conflict).length,
    busy: results.filter((r) => r.outcome === 'inconclusive' && hostWasBusy(r)).length,
  };
}

/**
 * Why a round that didn't confirm stops instead of trying more hypotheses, or null to go on. A conflict on the same
 * replay would only repeat; a round that busy replays could have confirmed is retried later (Retry), not escalated.
 */
export function stopReason(results: readonly MeasuredResult[], need: number): string | null {
  const s = roundSignals(results);
  if (s.conflicts > 0) return `the measured response and the vision check of the same replay disagreed in ${plural(s.conflicts, 'replay')}`;
  const reproduced = results.filter((r) => r.outcome === 'reproduced').length;
  if (s.busy > 0 && reproduced + s.busy >= need)
    return `host busy: ${plural(s.busy, 'replay')} measured under high load not counted; retry later`;
  return null;
}

function plural(n: number, w: string): string {
  return `${n} ${w}${n === 1 ? '' : 's'}`;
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
