// Findings flow pieces in isolation: state machine enforcement, retry/drop sweep, repro plan, known limits,
// dedupe rules, evidence/issue formatting, token refs.
import {
  canTransition,
  FINDING_STATUSES,
  FINDING_TRANSITIONS,
  type Finding,
  type FindingStatus,
  type Step,
  type SuspectReport,
} from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HashEmbedder } from '../src/embedder/index.js';
import { noopFindingsFlow } from '../src/findings/findings.js';
import { evaluateGate } from '../src/findings/gate.js';
import { matchKnownLimit } from '../src/findings/known-limits.js';
import { buildReproPath, MAX_REPRO_STEPS, replayActions } from '../src/findings/repro-plan.js';
import { buildEvidence, issueLabels, issueTitle, reportMarkdown } from '../src/github/evidence.js';
import { resolveSecretRef } from '../src/github/token.js';
import { ManualClock } from '../src/util/clock.js';
import { ControlError } from '../src/util/errors.js';
import { testControl } from './helpers/control.js';
import { fixtures, seedParents } from './helpers/env.js';

const b = fixtures();
const fixtureSteps = b.steps.filter((s) => s.session_id === 'ses_run1a1').sort((x, y) => x.seq - y.seq);
const image = fixtureSteps[3]!.screenshot_after;
const passGate: SuspectReport['gate'] = {
  act: null,
  symptom: { question: 'Is X shown?', answer: 'yes', explanation: 'yes it is', image },
};

let t: ReturnType<typeof testControl>;
let clock: ManualClock;
beforeEach(() => {
  clock = new ManualClock('2026-11-24T10:00:00.000Z');
  t = testControl({ clock });
  seedParents({ db: t.ctl.db, store: t.ctl.store } as never);
});
afterEach(() => t.close());

let n = 0;
function report(over: Partial<SuspectReport> = {}): SuspectReport {
  const step = fixtureSteps[5]!;
  return {
    finding_id: `fnd_unit${String(++n).padStart(4, '0')}`,
    project_id: 'prj_taskboard',
    job_id: step.job_id,
    session_id: 'ses_run1a1',
    step_id: step.id,
    screen_id: step.screen_at_capture.screen_id,
    title: `Unit finding ${n}`,
    severity: 'P3',
    expected: 'e',
    actual: `actual ${n}`,
    reported_steps: 's',
    symptom_check: 'q?',
    evidence: [{ kind: 'step', step_id: step.id, caption: 'c' }],
    reported_at: clock.now().toISOString(),
    gate: passGate,
    ...over,
  };
}

describe('FINDING_TRANSITIONS enforcement', () => {
  it('allows exactly the listed transitions and answers anything else with a conflict', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const all = FINDING_STATUSES as readonly FindingStatus[];
    for (const from of all) {
      for (const to of all) {
        // Put a finding into `from` directly, then try `to`.
        const f = await t.ctl.findings.storeSuspect(report());
        t.ctl.db.prepare('UPDATE findings SET status = ? WHERE id = ?').run(from, f.id);
        const go = () => t.ctl.findings.transition(f.id, to, 'control');
        if (canTransition(from, to)) expect(go().status, `${from} → ${to}`).toBe(to);
        else expect(go, `${from} → ${to}`).toThrow(ControlError);
      }
    }
    expect(Object.keys(FINDING_TRANSITIONS).sort()).toEqual([...all].sort());
  });

  it('files only confirmed findings', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const f = await t.ctl.findings.storeSuspect(report());
    await expect(t.ctl.findings.action(f.id, 'file_issue', null)).rejects.toThrow(/only confirmed/);
  });
});

describe('suspect gate', () => {
  it.each([
    [null, false, 'no gate evidence'],
    [{ act: null, symptom: null }, false, 'no symptom check'],
    [{ act: null, symptom: { ...passGate!.symptom!, answer: 'unclear' as const } }, false, 'answered "unclear"'],
    [passGate, true, null],
    [
      {
        act: {
          step_id: 'stp_x0001',
          verification: { outcome: 'exit' as const, verified: null, method: 'none' as const, retried: false, note: null },
        },
        symptom: passGate!.symptom,
      },
      true,
      null,
    ],
    [
      {
        act: {
          step_id: 'stp_x0001',
          verification: { outcome: 'inert' as const, verified: null, method: 'pixel' as const, retried: false, note: null },
        },
        symptom: passGate!.symptom,
      },
      true,
      null,
    ],
  ])('%#: passed=%s', (gate, passed, reason) => {
    const g = evaluateGate(gate);
    expect(g.passed).toBe(passed);
    if (reason) expect(g.reason).toContain(reason);
    else expect(g.reason).toBeNull();
  });
});

describe('retry sweep', () => {
  it('re-queues not reproduced findings after the wait and drops them after the policy rounds', async () => {
    const flow = t.ctl.findings.flow;
    t.ctl.findings.flow = noopFindingsFlow;
    const f = await t.ctl.findings.storeSuspect(report());
    for (const s of ['repro_queued', 'repro_running', 'not_reproduced'] as const) t.ctl.findings.transition(f.id, s, 'control');
    t.ctl.findings.patch(f.id, { reproRounds: 1 });
    t.ctl.findings.flow = flow;

    await t.ctl.findingsFlow.sweep();
    expect(t.ctl.findings.get(f.id).status).toBe('not_reproduced'); // too early
    clock.advance(25 * 3_600_000);
    await t.ctl.findingsFlow.sweep();
    expect(t.ctl.findings.get(f.id).status).toBe('repro_queued');
    expect(t.ctl.findings.reproRounds(f.id)).toBe(2);
    const jobs = t.ctl.db.prepare("SELECT persona_id, finding_id FROM jobs WHERE kind = 'repro' AND finding_id = ?").all(f.id);
    expect(jobs).toEqual([{ persona_id: 'per_explorer', finding_id: f.id }]);

    for (const s of ['repro_running', 'not_reproduced'] as const) t.ctl.findings.transition(f.id, s, 'control');
    t.ctl.findings.patch(f.id, { reproRounds: 4 });
    clock.advance(25 * 3_600_000);
    await t.ctl.findingsFlow.sweep();
    const dropped = t.ctl.findings.get(f.id);
    expect(dropped.status).toBe('dropped');
    expect(dropped.history.at(-1)!.note).toBe('not confirmed after 4 repro rounds');
  });
});

describe('repro plan', () => {
  it('replays act steps with their exact actions and marks the last one as the trigger', () => {
    const path = buildReproPath(fixtureSteps.slice(0, 8), null);
    expect(path).toHaveLength(7); // the first step is a look
    expect(path.at(-1)!.trigger).toBe(true);
    expect(path.filter((p) => p.trigger)).toHaveLength(1);
    expect(path[0]!.actions).toEqual(replayActions(fixtureSteps[1]!));
    expect(path[0]!.expected_after).toEqual(fixtureSteps[1]!.screenshot_after);
  });

  it('cuts long sessions to the last steps behind the shortest known route', () => {
    const many: Step[] = Array.from({ length: 40 }, (_, i) => ({
      ...fixtureSteps[1]!,
      id: `stp_many${String(i).padStart(4, '0')}`,
      seq: i + 1,
    }));
    const memory = {
      route: () => ({
        path: [
          { transition_id: 'trn_a0001', from_screen_id: 'scr_a0001', to_screen_id: 'scr_b0001', action: 'open the board', replay: [] },
        ],
        from_start: true,
      }),
    };
    const path = buildReproPath(many, memory as never);
    expect(path).toHaveLength(MAX_REPRO_STEPS + 1);
    expect(path[0]).toMatchObject({ instruction: 'open the board', transition_id: 'trn_a0001', actions: [] });
    expect(path[1]!.source_step_id).toBe('stp_many0015');
  });
});

describe('repro plan preamble', () => {
  it('keeps the recorded sign-in (typed inputs) in front of a cut window and routes on from where it ends', () => {
    const at = (i: number, screen: string, instruction: string): Step => ({
      ...fixtureSteps[1]!,
      id: `stp_pre${String(i).padStart(5, '0')}`,
      seq: i + 1,
      instruction,
      screen_at_capture: { ...fixtureSteps[1]!.screen_at_capture, screen_id: screen },
    });
    const signIn = [at(0, 'scr_auth0001', 'type email'), at(1, 'scr_auth0001', 'type password'), at(2, 'scr_board001', 'click Sign in')];
    const rest = Array.from({ length: 30 }, (_, i) => at(i + 3, 'scr_tasks001', `step ${i}`));
    const calls: unknown[] = [];
    const memory = {
      route: (q: unknown) => {
        calls.push(q);
        return {
          path: [{ transition_id: 'trn_b0001', from_screen_id: 'scr_board001', to_screen_id: 'scr_tasks001', action: 'open Tasks', replay: [] }],
          from_start: false,
        };
      },
    };
    const path = buildReproPath([...signIn, ...rest], memory as never);
    expect(path.slice(0, 3).map((p) => p.instruction)).toEqual(['type email', 'type password', 'click Sign in']);
    expect(path[0]!.actions).toEqual(replayActions(signIn[0]!));
    expect(calls).toEqual([{ from_screen_id: 'scr_board001', to_screen_id: 'scr_tasks001' }]);
    expect(path[3]).toMatchObject({ instruction: 'open Tasks', transition_id: 'trn_b0001' });
    expect(path).toHaveLength(3 + 1 + MAX_REPRO_STEPS);
    expect(path.filter((p) => p.trigger)).toHaveLength(1);
  });
});

describe('known limits', () => {
  const e = new HashEmbedder();
  it('matches by words or embedding and ignores unrelated suspects', async () => {
    const limits = ['Password reset emails are not sent in demo mode.', 'The browser build cannot export files.'];
    const hit = await matchKnownLimit(
      e,
      limits,
      { title: 'Export does nothing', actual: 'The browser build cannot export files to disk', expected: 'a file' },
      0.9,
    );
    expect(hit).toMatchObject({ limit: limits[1], method: 'words' });
    const miss = await matchKnownLimit(e, limits, { title: 'Counter off by one', actual: 'Footer shows 41 of 40', expected: '40' }, 0.9);
    expect(miss).toBeNull();
    expect(await matchKnownLimit(e, [], { title: 'x', actual: 'y', expected: 'z' }, 0.9)).toBeNull();
  });
});

describe('dedupe', () => {
  it('same screen + same symptom first, then semantic; unrelated findings stay apart', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const orig = await t.ctl.findings.storeSuspect(
      report({ title: 'Save button does nothing', actual: 'Clicking Save leaves the dialog open with no message.' }),
    );
    t.ctl.db.prepare("UPDATE findings SET status = 'confirmed' WHERE id = ?").run(orig.id);
    clock.advance(1000);
    const same = await t.ctl.findings.storeSuspect(
      report({ title: 'Save button does nothing', actual: 'Clicking Save leaves the dialog open with no message.' }),
    );
    const other = await t.ctl.findings.storeSuspect(
      report({ screen_id: 'scr_members', title: 'Invite accepts bad email', actual: 'The invite dialog closes for not-an-email.' }),
    );
    const d = t.ctl.findingsFlow.dedupe;
    const get = (id: string) => t.ctl.findings.get(id);
    expect(await d.find(same, 0.92, get)).toMatchObject({ original_id: orig.id, rule: 'same_screen_symptom' });
    expect(await d.find(other, 0.92, get)).toBeNull();
    // Older findings never point at newer ones.
    t.ctl.db.prepare("UPDATE findings SET status = 'confirmed' WHERE id = ?").run(same.id);
    expect(await d.find(orig, 0.92, get)).toBeNull();
  });
});

describe('evidence and issue formatting', () => {
  const f: Finding = {
    ...b.findings.find((x) => x.status === 'filed')!,
    gate: { ...passGate!, passed: true, reason: null },
    occurrences: 3,
  };
  it('report has steps, expected vs actual, the vision check and image links', () => {
    const md = reportMarkdown(f, [{ url: 'https://x.test/a.png', caption: 'After step 2' }], { replay: 'https://x.test/replay.json' });
    expect(md).toContain('## Steps to reproduce\nStart from a fresh app (seeded data), then:\n\n1. ');
    expect(md).toContain('← symptom appears');
    expect(md).toContain(`## Expected\n${f.expected}`);
    expect(md).toContain(`## Actual\n${f.actual}`);
    expect(md).toContain('**Seen:** 3×');
    expect(md).toContain('![After step 2](https://x.test/a.png)');
    expect(md).toContain('[replay.json](https://x.test/replay.json)');
  });
  it('bundle skips missing blobs and always has replay + report', () => {
    const ev = buildEvidence(f, (sha) => (sha === image.sha256 ? Buffer.from('png') : null));
    expect(ev.files.map((x) => x.path)).toEqual([`rover/${f.id}/symptom.png`, `rover/${f.id}/replay.json`, `rover/${f.id}/report.md`]);
  });
  it('labels and title', () => {
    expect(issueLabels(['rover', 'P1'], { severity: 'P1' })).toEqual(['rover', 'P1']);
    expect(issueTitle({ title: 'x'.repeat(200) })).toHaveLength(120);
  });
});

describe('token refs', () => {
  it('resolves env: and secret: (store first, env fallback), never anything else', () => {
    const env = { GITHUB_TOKEN: 'a', ROVERQA_SECRET_GH_TOKEN: 'b' };
    expect(resolveSecretRef('env:GITHUB_TOKEN', null, env)).toBe('a');
    expect(resolveSecretRef('secret:gh-token', null, env)).toBe('b');
    expect(resolveSecretRef('secret:gh-token', { resolveRef: () => 'c' }, env)).toBe('c');
    expect(resolveSecretRef('env:MISSING', null, env)).toBeNull();
    expect(resolveSecretRef('ghp_literal', null, env)).toBeNull();
  });
});
