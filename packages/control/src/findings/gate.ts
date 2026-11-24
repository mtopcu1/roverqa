// The suspect gate (spec §22): a report becomes a `suspect` only when the act that led to it was verified and a
// yes/no vision check on the relevant crop saw the symptom. Anything else is stored as `rejected_at_gate` with the
// reason, so the dashboard can show why. R1's false positives were all missed clicks that Midscene called "ok".
import type { GateResult, SuspectGate } from '@roverqa/shared';

export function evaluateGate(g: SuspectGate | null | undefined): GateResult {
  const fail = (reason: string): GateResult => ({ act: g?.act ?? null, symptom: g?.symptom ?? null, passed: false, reason });
  if (!g) return fail('no gate evidence: the agent sent neither an act verification nor a symptom check');
  const s = g.symptom;
  if (!s) return fail('no symptom check: a yes/no vision check of the symptom is required');
  if (s.answer !== 'yes') return fail(`symptom check answered "${s.answer}": ${s.explanation}`);
  const act = g.act;
  if (act) {
    const v = act.verification;
    // A control that does nothing even after a precise (deep-locate) retry is itself the symptom.
    const inertConfirmed = v.outcome === 'inert' && v.retried;
    if (v.verified === false && !inertConfirmed)
      return fail(
        `the act in step ${act.step_id} was not verified (${v.outcome}, ${v.method}${v.note ? `: ${v.note}` : ''}); likely a missed click`,
      );
    if (v.verified === null && v.outcome === 'inert' && !inertConfirmed)
      return fail(`the act in step ${act.step_id} changed nothing and was not retried; likely a missed click`);
  }
  return { act: act ?? null, symptom: s, passed: true, reason: null };
}
