// Who checks a run. Class of behaviour: a run has exactly one checker, set when it starts; a run from before the
// field existed says nothing, and nothing is guessed for it.
import { describe, expect, it } from 'vitest';
import { CheckedRun, RUN_CHECKERS, Run, runChecker } from '../src/model/runs.js';

const run = {
  id: 'run_01JABCDEFGHJKMNPQRSTVWXYZ0',
  project_id: 'proj_01JABCDEFGHJKMNPQRSTVWXYZ0',
  status: 'running',
  fleet: [{ persona_id: 'pers_01JABCDEFGHJKMNPQRSTVWXYZ0', count: 1 }],
  build_id: null,
  changelog: null,
  created_at: '2026-12-01T10:00:00.000Z',
  started_at: null,
  ended_at: null,
  end_reason: null,
  report: null,
};

describe('a run has exactly one checker (I15)', () => {
  it('the checker is the engine or the built-in one', () => {
    expect([...RUN_CHECKERS]).toEqual(['engine', 'builtin']);
    for (const checker of RUN_CHECKERS) expect(Run.parse({ ...run, checker }).checker).toBe(checker);
    for (const checker of ['both', 'none', '', null, ['engine']]) expect(Run.safeParse({ ...run, checker }).success).toBe(false);
  });

  it('a run created after this version cannot be without its checker', () => {
    expect(CheckedRun.safeParse({ ...run, checker: 'engine' }).success).toBe(true);
    expect(CheckedRun.safeParse(run).success).toBe(false);
    expect(CheckedRun.safeParse({ ...run, checker: undefined }).success).toBe(false);
  });

  it('a run from an older control still parses, and its checker is unknown, not a default', () => {
    const old = Run.parse(run);
    expect('checker' in old).toBe(false);
    expect(runChecker(old)).toEqual({ known: false, reason: 'not_tracked' });
    const now = runChecker(Run.parse({ ...run, checker: 'builtin' }));
    expect(now).toMatchObject({ known: true, value: 'builtin', confidence: 1 });
  });
});
