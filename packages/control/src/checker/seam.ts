// The checker seam. A run is checked by exactly one checker, `engine` or `builtin`, chosen when the run starts and
// written on it (I15). Everything control needs from a checker goes through the three interfaces here, and both
// checkers sit behind them as adapters, so no caller asks "is the engine on?" for a single call.
//
// What an adapter may answer:
// - A value that may be missing is a `Known<T>`. An adapter that cannot answer says unknown with a reason; it never
//   answers with an empty list, a default or the other checker's answer (I2).
// - Ids (leads, plans, screens, states, elements, defect keys) are the checker's own. Control carries them and
//   computes none (I18).
// - Both adapters answer with the same records (I19): `test/helpers/checker-contract.ts` is the one suite any adapter
//   must pass.
import type { Known, LeadPageV2, MapSnapshotV2, RunChecker, Targets, TargetsRequest, VerdictAnswer, VerifyPlanV2 } from '@roverqa/shared';

/** The map of a project as the checker knows it. Control shows it and routes with it and builds none beside it. */
export interface CheckerMap {
  snapshot(projectId: string): Promise<Known<MapSnapshotV2>>;
}

/** What is left to try for a job. An empty list: the checker knows nothing is left. Unknown: it cannot say. */
export interface CheckerTargets {
  targets(req: TargetsRequest): Promise<Targets>;
}

/** The leads a checker raised and the check of one of them. Every check is the check of a lead. */
export interface CheckerLeads {
  /** One page of a project's leads after `cursor` (null: from the start), in the order the checker raised them. */
  page(projectId: string, cursor: string | null, limit: number): Promise<Known<LeadPageV2>>;
  /** Ask for the check of a lead: the plan to replay next. */
  verify(projectId: string, leadId: string): Promise<Known<VerifyPlanV2>>;
  /** The verdict of a plan; unknown until its attempts are judged, and whenever the checker cannot say. */
  verdict(projectId: string, planId: string): Promise<VerdictAnswer>;
}

/** One checker behind the seam. */
export interface CheckerAdapter {
  readonly kind: RunChecker;
  readonly map: CheckerMap;
  readonly targets: CheckerTargets;
  readonly leads: CheckerLeads;
}
