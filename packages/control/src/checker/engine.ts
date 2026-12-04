// The engine behind the checker seam. It asks the engine and hands the answer on as sent. When the engine does not
// answer, the answer is unknown with the reason `infra`; nothing here knows another checker, so a run that started
// with the engine can never be answered by the built-in one (I15). Callers ask again later: records wait in control,
// lead checks wait, targets stay unknown, and `waiting()` says so for the run page.
//
// An engine that answers with a refusal did answer. "I do not hold this" (404) and "this cannot be done, because"
// (409 with the reason in the error's details) are unknowns with that reason, never `infra`: nothing waits on them.
import {
  errorMessage,
  infraUnknown,
  type Known,
  known,
  type LeadPageV2,
  type MapSnapshotV2,
  type Targets,
  type TargetsRequest,
  Unknown,
  type UnknownInfra,
  unknown,
  unknownShape,
  type VerdictAnswer,
  type VerifyPlanV2,
} from '@roverqa/shared';
import { z } from 'zod';
import { EngineCallError } from '../engine/client.js';
import type { CheckerAdapter, CheckerLeads, CheckerMap, CheckerTargets } from './seam.js';

/** The engine's record routes, as control calls them. Each call throws an EngineCallError when it gets no usable answer. */
export interface EngineCalls {
  targets(req: TargetsRequest): Promise<Targets>;
  map(projectId: string): Promise<MapSnapshotV2>;
  leads(projectId: string, cursor: string | null, limit: number): Promise<LeadPageV2>;
  verifyLead(projectId: string, leadId: string): Promise<VerifyPlanV2>;
  verdict(planId: string): Promise<VerdictAnswer>;
}

/** The name of the engine in an `infra` unknown. */
export const ENGINE_SERVICE = 'engine';

function infraKind(e: unknown): UnknownInfra['kind'] {
  if (!(e instanceof EngineCallError)) return 'outage';
  if (e.code === 'timeout') return 'timeout';
  if (e.code === 'unauthorized' || e.code === 'no_token') return 'auth';
  return 'outage';
}

/** The reason a refusal carries in the error's details: the same fields as an unknown, `known` left to this side. */
const RefusalDetails = z.object({ reason: unknownShape.reason, detail: unknownShape.detail, infra: unknownShape.infra });

/**
 * The engine answered, and its answer is a refusal: "I do not hold this" (404), or "this cannot be done" (409) with
 * the reason in its details. A question to ask differently, or an answer to keep, not one to wait on.
 */
function refused(e: unknown): e is EngineCallError {
  return e instanceof EngineCallError && (e.code === 'not_found' || e.status === 404 || e.code === 'conflict' || e.status === 409);
}

/** The unknown a refusal stands for: the reason as the engine sent it when it sent a readable one, else not applicable. */
function refusal(e: EngineCallError): Unknown {
  const message = errorMessage(e);
  const details = e.code === 'conflict' || e.status === 409 ? RefusalDetails.safeParse(e.details) : null;
  if (!details?.success) return unknown('not_applicable', message);
  const { reason, detail, infra } = details.data;
  const sent = Unknown.safeParse({ known: false, reason, detail: detail ?? message, ...(infra ? { infra } : {}) });
  return sent.success ? sent.data : unknown('not_applicable', message);
}

/** Why the engine gave no usable answer, as an unknown. The one place an engine error becomes an unknown. */
export function engineUnknown(e: unknown): Unknown {
  if (refused(e)) return refusal(e);
  return infraUnknown({ service: ENGINE_SERVICE, kind: infraKind(e) }, errorMessage(e));
}

export class EngineChecker implements CheckerAdapter {
  readonly kind = 'engine';
  readonly map: CheckerMap;
  readonly targets: CheckerTargets;
  readonly leads: CheckerLeads;
  private unanswered: Unknown | null = null;

  constructor(private readonly calls: EngineCalls) {
    // What the engine sends bare is known because the engine said it; an answer that is a Known already passes as sent.
    const said = <T>(value: T): Known<T> => known(value, 1, ENGINE_SERVICE);
    this.map = { snapshot: (projectId) => this.ask(() => this.calls.map(projectId).then(said)) };
    this.targets = { targets: (req) => this.ask(() => this.calls.targets(req)) };
    this.leads = {
      page: (projectId, cursor, limit) => this.ask(() => this.calls.leads(projectId, cursor, limit).then(said)),
      verify: (projectId, leadId) => this.ask(() => this.calls.verifyLead(projectId, leadId).then(said)),
      verdict: (_projectId, planId) => this.ask(() => this.calls.verdict(planId)),
    };
  }

  /** Why the last question got no answer; null once the engine answered again. The run page's "waiting for the engine". */
  waiting(): Unknown | null {
    return this.unanswered;
  }

  private async ask<T>(call: () => Promise<Known<T>>): Promise<Known<T>> {
    try {
      const answer = await call();
      this.unanswered = null;
      return answer;
    } catch (e) {
      const why = engineUnknown(e);
      // An engine that refused did answer: nothing waits on it.
      this.unanswered = refused(e) ? null : why;
      return why;
    }
  }
}
