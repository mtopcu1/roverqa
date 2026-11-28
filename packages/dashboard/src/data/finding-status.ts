// One place for what each finding status means in the dashboard: its Findings group, its Map chip and the actions a
// user may take. The record is exhaustive, so a new contract status fails the typecheck here instead of falling into
// a default; the actions come from the contract's FINDING_USER_ACTION_FROM, so they can't drift from what control allows.
import { FINDING_STATUSES, type FindingStatus, userActionAllowed } from '@roverqa/shared';

/** Findings page filter group (the chips, except "All"). */
export type FindingGroup = 'confirmed' | 'suspect' | 'repro' | 'filed' | 'merged' | 'dismissed';
/** Map › Flows status chip. The Map has fewer chips than the Findings page. */
export type MapStatusChip = 'confirmed' | 'filed' | 'repro' | 'not_reproduced' | 'rejected';

export const FINDING_STATUS_VIEW: Record<FindingStatus, { group: FindingGroup; chip: MapStatusChip }> = {
  suspect: { group: 'suspect', chip: 'repro' },
  repro_queued: { group: 'repro', chip: 'repro' },
  repro_running: { group: 'repro', chip: 'repro' },
  reproduced: { group: 'repro', chip: 'repro' },
  confirmed: { group: 'confirmed', chip: 'confirmed' },
  filed: { group: 'filed', chip: 'filed' },
  finished: { group: 'filed', chip: 'filed' },
  duplicate: { group: 'merged', chip: 'rejected' },
  unconfirmed: { group: 'suspect', chip: 'not_reproduced' },
  flaky: { group: 'suspect', chip: 'not_reproduced' },
  not_reproduced: { group: 'suspect', chip: 'not_reproduced' },
  inconclusive: { group: 'suspect', chip: 'not_reproduced' },
  dropped: { group: 'dismissed', chip: 'not_reproduced' },
  rejected: { group: 'dismissed', chip: 'rejected' },
  known_limit: { group: 'dismissed', chip: 'rejected' },
  rejected_at_gate: { group: 'dismissed', chip: 'rejected' },
};

/** The statuses in a Findings group, in contract order. */
export const statusesInGroup = (g: FindingGroup): FindingStatus[] => FINDING_STATUSES.filter((s) => FINDING_STATUS_VIEW[s].group === g);
/** The statuses behind a Map chip, in contract order. */
export const statusesInChip = (c: MapStatusChip): FindingStatus[] => FINDING_STATUSES.filter((s) => FINDING_STATUS_VIEW[s].chip === c);

export interface FindingActions {
  retry: boolean;
  reject: boolean;
  knownLimit: boolean;
  file: boolean;
  unmerge: boolean;
}

/** Actions a user may take on a finding: the contract's user-action table (the same one control enforces). */
export function findingActions(s: FindingStatus): FindingActions {
  return {
    retry: userActionAllowed('retry_repro', s),
    reject: userActionAllowed('reject', s),
    knownLimit: userActionAllowed('mark_known_limit', s),
    file: userActionAllowed('file_issue', s),
    unmerge: userActionAllowed('unmerge', s),
  };
}
