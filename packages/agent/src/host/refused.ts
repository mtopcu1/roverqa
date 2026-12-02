// A step whose model call was refused (docs/reference/infra-errors.md): it reads as the refusal, never as the app's
// doing ("element not found", "nothing happened").
import { infraErrorLine, type McpToolOutput, type Step } from '@roverqa/shared';
import type { ActOutcome } from '../hands/port.js';

/** A step's result: `infra_error` with the refusal when the vision service refused, else the act's own outcome. */
export function stepResult(o: ActOutcome, verification: Step['result']['verification']): Step['result'] {
  if (!o.infra) return { status: o.status, summary: o.summary, error: o.error, verification };
  return { status: 'infra_error', summary: o.summary, error: infraErrorLine(o.infra), verification, infra_error: o.infra };
}

/** The status and error the brain sees for an act: a refusal says it isn't the app's doing. */
export function actStatus(o: ActOutcome): { status: Step['result']['status']; error: string | null } {
  if (!o.infra) return { status: o.status, error: o.error };
  return { status: 'infra_error', error: `${infraErrorLine(o.infra)} (the vision service refused; not the app's doing)` };
}

/** An act that never reached the app: refused before acting (a credential off the sign-in form) or by the vision service. */
export function neverActed(out: Pick<McpToolOutput<'act'>, 'rejected' | 'status'>): boolean {
  return !!out.rejected || out.status === 'infra_error';
}
