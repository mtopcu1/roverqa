// The verification report (docs/reference/findings.md#verification-boundary): one reading of a finding's
// verification for every view. The issue and the repro PDF show the same path, and the issue's "Reproduced" row and
// its flaky label count the round that confirmed the finding, never every attempt of every round.
import type { Finding, ReproAttempt, ReproStep, VerifyReport } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { engineReport } from '../src/engine/verify-views.js';
import { trimToStateChanges } from '../src/findings/repro-plan.js';
import { confirmingRound, verificationReport } from '../src/findings/verification-report.js';
import { emptyContext, FLAKY_LABEL, issueBody, issueLabels, issueView } from '../src/github/evidence.js';
import { seedFixtures } from '../src/seed.js';
import { testControl } from './helpers/control.js';
import { fixtures } from './helpers/env.js';
import { engineFixture } from './helpers/fake-engine.js';

type T = ReturnType<typeof testControl>;
let t: T;

beforeAll(async () => {
  t = testControl();
  await seedFixtures(t.ctl, fixtures());
});
afterAll(() => t.close());

const attempt = (base: ReproAttempt, id: string, job: string, outcome: ReproAttempt['outcome']): ReproAttempt => ({
  ...base,
  id,
  job_id: job,
  outcome,
});

/** A finding retried once: round 1 (job_round1) reproduced 1 of 3, round 2 (job_round2) 3 of 3. */
function retried(): Finding {
  const f = t.ctl.findings.get('fnd_tb0001');
  const a = f.repro_attempts[0]!;
  return {
    ...f,
    repro_attempts: [
      attempt(a, 'rat_round1a', 'job_round1', 'reproduced'),
      attempt(a, 'rat_round1b', 'job_round1', 'not_reproduced'),
      attempt(a, 'rat_round1c', 'job_round1', 'not_reproduced'),
      attempt(a, 'rat_round2a', 'job_round2', 'reproduced'),
      attempt(a, 'rat_round2b', 'job_round2', 'reproduced'),
      attempt(a, 'rat_round2c', 'job_round2', 'reproduced'),
    ],
  };
}

const actions = (steps: readonly { action: string }[]) => steps.slice(0, -1).map((s) => s.action);
const instructions = (path: readonly ReproStep[]) => path.map((s) => s.instruction);
/** As the PDF prints them: credential refs masked. */
const printed = (path: readonly ReproStep[]) => instructions(path).map((x) => x.replace(/\{\{cred:[^}]+\}\}/g, '‹secret›'));

describe('verificationReport: one view of a verification', () => {
  it('the issue and the repro PDF show the same path, also when the short path is longer than the trimmed recording', () => {
    // fnd_tb0002: a verified 5-step short path; its recorded path is 3 steps after trimming.
    const f = t.ctl.findings.get('fnd_tb0002');
    const r = verificationReport(f);
    expect(r.short).toBe(false);
    expect(instructions(r.path)).toEqual(instructions(trimToStateChanges(f.repro_path)));
    expect(instructions(issueView(f).repro_path)).toEqual(instructions(r.path));
    expect(actions(t.ctl.reproPdf.input(f).steps)).toEqual(printed(r.path));
  });

  it("an engine-verified finding shows a user's verified analysis when it is no longer than the engine's shortest steps", () => {
    const f = t.ctl.findings.get('fnd_tb0001');
    const short = f.repro_analysis!.short_path;
    const step = (i: number): ReproStep => ({ ...short[0]!, trigger: false, instruction: `engine step ${i}` });
    const r = engineFixture('verify-report') as VerifyReport;
    const longer = { ...r, attempts: [], shortest_steps: [...short.map((_, i) => step(i)), step(99)] };
    expect(instructions(engineReport(f, longer).path)).toEqual(instructions(short));
    const shorter = { ...r, attempts: [], shortest_steps: [step(0)] };
    expect(instructions(engineReport(f, shorter).path)).toEqual(['engine step 0']);
    expect(instructions(engineReport({ ...f, repro_analysis: null }, longer).path)).toEqual(instructions(longer.shortest_steps));
  });

  it('a verified short path no longer than the recording is the path of both', () => {
    const f = t.ctl.findings.get('fnd_tb0001');
    const r = verificationReport(f);
    expect(r.short).toBe(true);
    expect(r.recorded).toBeNull();
    expect(instructions(r.path)).toEqual(instructions(f.repro_analysis!.short_path));
    expect(r.fullPath).toHaveLength(f.repro_analysis!.full_path.length);
    expect(actions(t.ctl.reproPdf.input(f).steps)).toEqual(printed(issueView(f).repro_path));
  });

  it('a recorded path keeps the index of every step it shows, so live screenshots stay on their steps', () => {
    const f = t.ctl.findings.get('fnd_tb0002');
    const hover: ReproStep = {
      ...f.repro_path[0]!,
      instruction: 'Hover the menu',
      trigger: false,
      source_step_id: 'stp_hover',
      actions: [{ ...(f.repro_path[0]!.actions?.[0] ?? {}), action_type: 'Hover' } as never],
    };
    const path = [f.repro_path[0]!, hover, ...f.repro_path.slice(1)];
    const r = verificationReport({ ...f, repro_path: path, repro_analysis: null });
    expect(r.short).toBe(false);
    expect(r.recorded).toEqual([0, 2, 3]);
    expect(r.recorded!.map((i) => path[i]!.instruction)).toEqual(instructions(r.path));
    expect(r.fullPath).toHaveLength(4);
  });

  it('counts the round that confirmed the finding: the last one that reproduced', () => {
    const f = retried();
    expect(confirmingRound(f.repro_attempts).map((a) => a.id)).toEqual(['rat_round2a', 'rat_round2b', 'rat_round2c']);
    const r = verificationReport(f);
    expect([r.reproduced, r.attempts.length]).toEqual([3, 3]);
    // Without a reproduced attempt, the last round; without any finished attempt, nothing was replayed.
    const lost = f.repro_attempts.map((a) => ({ ...a, outcome: a.job_id === 'job_round2' ? null : ('not_reproduced' as const) }));
    expect(confirmingRound(lost).map((a) => a.id)).toEqual(['rat_round1a', 'rat_round1b', 'rat_round1c']);
    expect(verificationReport({ ...f, repro_attempts: [] })).toMatchObject({ attempts: [], reproduced: 0 });
  });

  it("the issue's Reproduced row and flaky label read the confirming round, not every attempt", () => {
    const f = retried();
    const body = issueBody(issueView(f), emptyContext(), [], (p) => p);
    expect(body).toContain('| Reproduced | 3 / 3 on a fresh app');
    expect(issueLabels(['rover'], f)).not.toContain(FLAKY_LABEL);
    // A confirming round that reproduced once is flaky, whatever an earlier round did.
    const once = {
      ...f,
      repro_attempts: f.repro_attempts.map((a) =>
        a.id === 'rat_round1a' ? a : { ...a, outcome: a.id === 'rat_round2a' ? a.outcome : ('not_reproduced' as const) },
      ),
    };
    expect(issueLabels(['rover'], once)).toContain(FLAKY_LABEL);
  });

  it("the issue shows the report it is given (the engine's), not a recount of the finding", () => {
    const f = retried();
    const report = { ...verificationReport(f), reproduced: 2, attempts: retried().repro_attempts.slice(3, 5) };
    const body = issueBody(issueView(f, report), { ...emptyContext(), report }, [], (p) => p);
    expect(body).toContain('| Reproduced | 2 / 2 on a fresh app');
    expect(issueLabels(['rover'], f, null, { ...report, reproduced: 1 })).toContain(FLAKY_LABEL);
  });
});
