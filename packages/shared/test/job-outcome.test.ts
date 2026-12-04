// Records control owns: how a job ended, what was assigned to an agent and what came of it, the health of an app
// instance, and who checks a run. Class of behaviour: when something did not happen, the record says why in a form a
// machine can group on, and never leaves it to a free text or a missing field.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { newRecordId } from '../src/ids.js';
import { JobOutcome } from '../src/model/job-outcome.js';
import { fieldProblems, infraUnknown, known, UNKNOWN_REASONS, unknown, unknownProblems } from '../src/model/known.js';
import { ASSIGNMENT_SKIP_REASONS, Assignment, AssignmentResult } from '../src/model/steering.js';

const ok = (schema: z.ZodType, v: unknown) => schema.safeParse(v).success;
const assignmentId = newRecordId('assignment');

describe('a blocked job always carries a reason from the shared list, and a skipped assignment always carries a reason code', () => {
  it('a blocked job without a reason is refused', () => {
    expect(ok(JobOutcome, { type: 'blocked' })).toBe(false);
    expect(ok(JobOutcome, { type: 'blocked', reason: 'the model service refused' })).toBe(false);
    expect(ok(JobOutcome, { type: 'blocked', reason: { known: false } })).toBe(false);
    expect(ok(JobOutcome, { type: 'blocked', reason: { known: false, reason: 'out_of_luck' } })).toBe(false);
  });

  it('a blocked job takes every reason of the shared list, and the service when one failed', () => {
    for (const reason of UNKNOWN_REASONS.filter((r) => r !== 'infra'))
      expect(ok(JobOutcome, { type: 'blocked', reason: unknown(reason) }), reason).toBe(true);
    expect(
      ok(JobOutcome, { type: 'blocked', reason: infraUnknown({ service: 'brain', kind: 'budget' }, 'the monthly limit is used up') }),
    ).toBe(true);
    expect(ok(JobOutcome, { type: 'blocked', reason: { known: false, reason: 'infra' } })).toBe(false);
  });

  it('a skipped assignment without a reason code is refused', () => {
    const skipped = (result: Record<string, unknown>) => ({ assignment_id: assignmentId, result: { type: 'skipped', ...result } });
    expect(ok(AssignmentResult, skipped({}))).toBe(false);
    expect(ok(AssignmentResult, skipped({ said: 'I could not find it' }))).toBe(false);
    expect(ok(AssignmentResult, skipped({ reason_code: 'did_not_feel_like_it' }))).toBe(false);
    for (const reason_code of ASSIGNMENT_SKIP_REASONS) expect(ok(AssignmentResult, skipped({ reason_code })), reason_code).toBe(true);
    expect(ok(AssignmentResult, skipped({ reason_code: 'other', said: 'the page asked for a file I do not have' }))).toBe(true);
    expect([...ASSIGNMENT_SKIP_REASONS]).toEqual([
      'no_route',
      'not_visible',
      'blocked_by_layer',
      'not_a_control',
      'needs_data',
      'app_blank',
      'not_attempted',
      'other',
    ]);
  });

  it('an executed assignment names the inputs it took, and at least one', () => {
    const executed = (input_ids: unknown) => ({ assignment_id: assignmentId, result: { type: 'executed', input_ids } });
    expect(ok(AssignmentResult, executed([newRecordId('input')]))).toBe(true);
    expect(ok(AssignmentResult, executed([]))).toBe(false);
    expect(ok(AssignmentResult, executed(undefined))).toBe(false);
    expect(ok(AssignmentResult, { assignment_id: assignmentId, result: { type: 'done' } })).toBe(false);
  });
});

describe('how a job ended', () => {
  it('is one of five ends, each with what it needs', () => {
    expect(ok(JobOutcome, { type: 'completed' })).toBe(true);
    expect(ok(JobOutcome, { type: 'cancelled' })).toBe(true);
    expect(ok(JobOutcome, { type: 'gave_up', said: 'the login never worked' })).toBe(true);
    expect(ok(JobOutcome, { type: 'failed', error: 'the container exited with 137' })).toBe(true);
    expect(ok(JobOutcome, { type: 'gave_up' })).toBe(false);
    expect(ok(JobOutcome, { type: 'failed' })).toBe(false);
    expect(ok(JobOutcome, { type: 'failed', error: '' })).toBe(false);
    expect(ok(JobOutcome, { type: 'timeout' })).toBe(false);
    expect(ok(JobOutcome, 'completed')).toBe(false);
  });

  it('blocked is not failed: a job that could not go on is never read as one that broke', () => {
    expect(ok(JobOutcome, { type: 'failed', reason: unknown('app_unhealthy') })).toBe(false);
    expect(ok(JobOutcome, { type: 'blocked', error: 'x' })).toBe(false);
  });
});

describe('an assignment', () => {
  const assignment = {
    id: assignmentId,
    job_id: 'job_01JABCDEFGHJKMNPQRSTVWXYZ0',
    target: {
      id: 't:1',
      screen_id: 'scr:settings',
      state_id: 'st:settings:plain',
      element: { element_id: known('el:save', 0.9, 'match') },
      label: 'Save',
      why: { type: 'untried' },
    },
  };

  it('is a target for a job, and the target names its element by id', () => {
    expect(ok(Assignment, assignment)).toBe(true);
    expect(
      ok(Assignment, { ...assignment, target: { ...assignment.target, element: { label: 'Save', type: 'button', region: null } } }),
    ).toBe(false);
    expect(ok(Assignment, { ...assignment, target: undefined })).toBe(false);
    expect(ok(Assignment, { ...assignment, id: 'pick_01JABCDEFGHJKMNPQRSTVWXYZ0' })).toBe(false);
  });

  it('keeps an element id that is not known as unknown', () => {
    expect(unknownProblems(Assignment, assignment)).toEqual([]);
  });

  it.each([
    ['Assignment', Assignment],
    ['AssignmentResult', AssignmentResult],
    ['JobOutcome', JobOutcome],
  ] as const)('%s has no nullable, defaulted or untyped field', (_, schema) => {
    expect(fieldProblems(schema)).toEqual([]);
  });
});
