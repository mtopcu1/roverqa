// The suspect gate (spec §22): a report becomes a `suspect` only when the act that led to it was verified and a
// yes/no vision check on the relevant crop saw the symptom. Anything else is stored as `rejected_at_gate` with the
// reason, so the dashboard can show why. R1's false positives were all missed clicks that Midscene called "ok".
import type { GateResult, Known, SuspectGate, Unknown } from '@roverqa/shared';

export function evaluateGate(g: SuspectGate | null | undefined): GateResult {
  // An engine lead's facts stay on the stored gate: they show what the suspect rests on in place of a live act.
  const facts = g?.facts ? { facts: g.facts } : {};
  const fail = (reason: string): GateResult => ({ act: g?.act ?? null, symptom: g?.symptom ?? null, ...facts, passed: false, reason });
  if (!g) return fail('no gate evidence: the agent sent neither an act verification nor a symptom check');
  const s = g.symptom;
  if (!s) return fail('no symptom check: a yes/no vision check of the symptom is required');
  if (s.answer !== 'yes') return fail(`symptom check answered "${s.answer}": ${s.explanation}`);
  const act = g.act;
  if (act) {
    const v = act.verification;
    // SPEC §22: a failed act (retried or not) never becomes a suspect by itself; dead controls are reported by the
    // agent as element outcomes, not through report_suspect. `verified: null` stays open: for Escape/hover/scroll
    // "nothing changed" can be the symptom itself, and the symptom check decides. The exception is no reaction:
    // nothing changed for the whole grace period, also not after a second click on the same element, and the
    // missing reaction is the symptom (docs/findings.md#slow-response-and-no-reaction).
    if (v.verified === false && v.response?.reaction !== 'none')
      return fail(
        `the act in step ${act.step_id} was not verified (${v.outcome}, ${v.method}${v.retried ? ', after a retry' : ''}${v.note ? `: ${v.note}` : ''}); likely a missed click`,
      );
  }
  return { act: act ?? null, symptom: s, ...facts, passed: true, reason: null };
}

/** What the gate says of a claim whose symptom check is a measurement: passed, or held with the reason. */
export type ClaimGate = { passed: true } | { passed: false; reason: string; unknown: Unknown | null };

/**
 * The same gate for a claim that came as a record: only a symptom check that answered yes passes. A check without
 * an answer is held as unknown, with its reason; it is never read as a no.
 */
export function claimGate(symptom: Known<'yes' | 'no'>): ClaimGate {
  if (!symptom.known) return { passed: false, reason: symptom.reason, unknown: symptom };
  if (symptom.value !== 'yes') return { passed: false, reason: 'symptom_not_seen', unknown: null };
  return { passed: true };
}
