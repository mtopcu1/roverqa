import { describe, expect, it } from 'vitest';
import {
  ActVerification,
  DEFAULT_TIMEOUTS,
  FINDING_KIND_UI,
  FINDING_KINDS,
  findingKind,
  GRACE_CHECK_MS,
  JobAssignment,
  ReproAttempt,
  SuspectReport,
} from '../src/index.js';

describe('grace period and timing findings (contract)', () => {
  it('defaults: grace 3000 ms, slow above 1000 ms, checks every 250 ms', () => {
    expect(DEFAULT_TIMEOUTS.grace_ms).toBe(3000);
    expect(DEFAULT_TIMEOUTS.slow_response_ms).toBe(1000);
    expect(DEFAULT_TIMEOUTS.settle_ms).toBe(600);
    expect(GRACE_CHECK_MS).toBe(250);
  });

  it('every timing kind has its own issue label; old findings are bugs', () => {
    expect(FINDING_KINDS).toEqual(['bug', 'slow_response', 'no_reaction']);
    expect(FINDING_KIND_UI.slow_response.issue_label).toBe('rover:performance');
    expect(FINDING_KIND_UI.no_reaction.issue_label).toBe('rover:no-reaction');
    expect(FINDING_KIND_UI.bug.issue_label).toBeNull();
    expect(findingKind({})).toBe('bug');
    expect(findingKind({ kind: 'no_reaction' })).toBe('no_reaction');
  });

  it('act verification, suspect report and repro attempt carry measured responses (all optional)', () => {
    const response = {
      reaction: 'within_grace',
      response_ms: 1500,
      grace_used: true,
      grace_ms: 3000,
      check_ms: 250,
      slow_response_ms: 1000,
    };
    expect(
      ActVerification.parse({ outcome: 'exit', verified: true, method: 'pixel', retried: false, note: null, response }).response,
    ).toEqual(response);
    expect(
      ActVerification.parse({ outcome: 'exit', verified: true, method: 'pixel', retried: false, note: null }).response,
    ).toBeUndefined();
    const attempt = {
      id: 'rep_01J0000000000000000000000A',
      job_id: 'job_01J0000000000000000000000A',
      started_at: '2026-11-25T10:00:00.000Z',
      ended_at: '2026-11-25T10:00:05.000Z',
      outcome: 'reproduced',
      failed_at_step: null,
      vision_check: null,
    };
    expect(
      ReproAttempt.parse({ ...attempt, response: { response_ms: null, grace_ms: 3000, check_ms: 250 } }).response?.response_ms,
    ).toBeNull();
    expect(ReproAttempt.parse(attempt).response).toBeUndefined();
    expect(SuspectReport.shape.kind.parse(undefined)).toBeUndefined();
    expect(JobAssignment.shape.repro.unwrap().shape.response_check.parse(undefined)).toBeUndefined();
  });
});
