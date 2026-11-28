import { describe, expect, it } from 'vitest';
import { canTransition, FINDING_STATUSES, FINDING_USER_ACTION_FROM, FINDING_USER_ACTIONS } from '../src/index.js';

describe('finding user actions', () => {
  it('every status-changing action is a transition the state machine allows', () => {
    const to = {
      retry_repro: 'repro_queued',
      reject: 'rejected',
      mark_known_limit: 'known_limit',
      file_issue: 'filed',
      unmerge: 'repro_queued',
    } as const;
    for (const [action, target] of Object.entries(to))
      for (const from of FINDING_USER_ACTION_FROM[action as keyof typeof to])
        expect(canTransition(from, target), `${action} from ${from}`).toBe(true);
  });

  it('lists every action, and only known statuses', () => {
    expect(Object.keys(FINDING_USER_ACTION_FROM).sort()).toEqual([...FINDING_USER_ACTIONS].sort());
    for (const from of Object.values(FINDING_USER_ACTION_FROM).flat()) expect(FINDING_STATUSES).toContain(from);
  });
});
