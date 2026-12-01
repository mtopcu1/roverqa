// Findings flow pieces in isolation: state machine enforcement, retry/drop sweep, repro plan, known limits,
// dedupe rules, evidence/issue formatting, token refs.
import {
  canTransition,
  FINDING_STATUSES,
  FINDING_TRANSITIONS,
  FINDING_USER_ACTIONS,
  type Finding,
  type FindingStatus,
  type ReproAnalysis,
  type ReproStep,
  type Step,
  SubStep,
  type SuspectReport,
  userActionAllowed,
} from '@roverqa/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HashEmbedder } from '../src/embedder/index.js';
import { noopFindingsFlow } from '../src/findings/findings.js';
import { evaluateGate } from '../src/findings/gate.js';
import { matchKnownLimit } from '../src/findings/known-limits.js';
import { buildReproPath, MAX_REPRO_STEPS, replayActions, trimToStateChanges } from '../src/findings/repro-plan.js';
import { GitHubClient, GitHubError, redactTokens } from '../src/github/client.js';
import { githubControlError } from '../src/github/errors.js';
import {
  areaLabel,
  boldLabels,
  buildEvidence,
  codeSpan,
  emptyContext,
  evidenceDir,
  fullPathSection,
  ISSUE_BODY_MAX,
  type IssueContext,
  issueBody,
  issueLabels,
  issueMarker,
  issueTitle,
  issueView,
  maskFinding,
  maskSecrets,
  replayYaml,
  reproLine,
  showsShortPath,
} from '../src/github/evidence.js';
import { filingNote, IssueFiler, withNote } from '../src/github/filer.js';
import { ManualClock } from '../src/util/clock.js';
import { ControlError } from '../src/util/errors.js';
import { testControl } from './helpers/control.js';
import { TableEmbedder } from './helpers/embedder.js';
import { fixtures, seedParents } from './helpers/env.js';
import { GitHubMock } from './helpers/github-mock.js';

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
    severity: 'S4',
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

  it("user actions are accepted exactly where the contract's user-action table allows them", async () => {
    const seen: string[] = [];
    t.ctl.findings.flow = {
      ...noopFindingsFlow,
      fileIssue: (f) => f,
      analyzeRepro: (f) => f,
      unmerge: (f) => f,
      onReproRequested: (f) => void seen.push(f.id),
    };
    for (const status of FINDING_STATUSES)
      for (const action of FINDING_USER_ACTIONS) {
        const f = await t.ctl.findings.storeSuspect(report());
        const other = await t.ctl.findings.storeSuspect(report({ title: `other ${status} ${action}` }));
        t.ctl.db
          .prepare('UPDATE findings SET status = ?, duplicate_of = ? WHERE id = ?')
          .run(status, status === 'duplicate' ? other.id : null, f.id);
        const ok = await t.ctl.findings.action(f.id, action, null).then(
          () => true,
          (e) => {
            expect(e, `${action} from ${status}`).toBeInstanceOf(ControlError);
            expect((e as ControlError).code).toBe('conflict');
            return false;
          },
        );
        expect(ok, `${action} from ${status}`).toBe(userActionAllowed(action, status));
      }
  });

  it('files only confirmed findings', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const f = await t.ctl.findings.storeSuspect(report());
    await expect(t.ctl.findings.action(f.id, 'file_issue', null)).rejects.toThrow(/file_issue needs one of: confirmed/);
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

  it('counts the wait from the verdict: a new sighting joining the head does not postpone its retry', async () => {
    const flow = t.ctl.findings.flow;
    t.ctl.findings.flow = noopFindingsFlow;
    const same = { title: 'Counter off by one', actual: 'The counter shows one more than the list' };
    const head = await t.ctl.findings.storeSuspect(report(same));
    for (const s of ['repro_queued', 'repro_running', 'not_reproduced'] as const) t.ctl.findings.transition(head.id, s, 'control');
    t.ctl.findings.patch(head.id, { reproRounds: 1 });
    t.ctl.findings.flow = flow;
    // 23 h after the verdict another agent sees the same bug: it joins the cluster (the head's row changes).
    clock.advance(23 * 3_600_000);
    const dup = await t.ctl.findings.storeSuspect(report({ ...same, reported_at: clock.now().toISOString() }));
    expect(t.ctl.findings.get(dup.id).status).toBe('duplicate');
    // 25 h after the verdict the head is due.
    clock.advance(2 * 3_600_000);
    await t.ctl.findingsFlow.sweep();
    expect(t.ctl.findings.get(head.id).status).toBe('repro_queued');
  });
});

describe('per-finding serialisation', () => {
  it("runs a finding's flow work in order and forgets the finding once it is done", async () => {
    const flow = t.ctl.findingsFlow as unknown as {
      serial<T>(id: string, fn: () => Promise<T>): Promise<T>;
      chains: Map<string, unknown>;
    };
    const order: string[] = [];
    const first = flow.serial('fnd_chain0001', async () => {
      await new Promise((r) => setImmediate(r));
      order.push('first');
      throw new Error('boom');
    });
    const second = flow.serial('fnd_chain0001', async () => order.push('second'));
    expect(flow.chains.size).toBe(1);
    await first.catch(() => {});
    // A third call while the second is still queued keeps the entry.
    const third = flow.serial('fnd_chain0001', async () => order.push('third'));
    await second;
    expect(flow.chains.size).toBe(1);
    await third;
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual(['first', 'second', 'third']);
    expect(flow.chains.size).toBe(0);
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

  it('a "second click" trigger replays only the first try (the click the app ignored)', () => {
    const base = fixtureSteps[1]!;
    const tap = base.substeps.find((x) => x.kind === 'action' && x.status === 'finished' && x.action_type)!;
    const step: Step = {
      ...base,
      substeps: [tap, { ...tap, index: tap.index + 1 }],
      result: {
        ...base.result,
        verification: { outcome: 'local', verified: true, method: 'pixel', retried: true, note: 'second click', first_try_substeps: 1 },
      },
    };
    expect(replayActions(step)).toHaveLength(2);
    const path = buildReproPath([step], null);
    expect(path[0]!.trigger).toBe(true);
    expect(path[0]!.actions).toHaveLength(1);
    // Not the trigger: the step replays as recorded (both clicks), so the path still reaches the same state.
    expect(buildReproPath([step, fixtureSteps[2]!], null)[0]!.actions).toHaveLength(2);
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

  it('trims the issue path to steps that changed something', () => {
    const act = (type: string) => ({
      action_type: type,
      center: [1, 1] as [number, number],
      text: null,
      key: null,
      scroll: null,
      locate_prompt: 'x',
    });
    const step = (n: number, phash: string, actions: ReturnType<typeof act>[], trigger = false) => ({
      instruction: `step ${n}`,
      transition_id: null,
      expected_screen_id: 'scr_a0001',
      trigger,
      source_step_id: `stp_trim000${n}`,
      actions,
      expected_after: null,
      expected_phash: phash,
    });
    const path = [
      step(1, 'aaaaaaaaaaaaaaaa', [act('Tap')]),
      step(2, 'aaaaaaaaaaaaaaaa', [act('Tap')]), // clicked, nothing changed → dropped
      step(3, 'bbbbbbbbbbbbbbbb', [act('Hover')]), // hover only → dropped
      step(4, 'aaaaaaaaaaaaaaaa', [act('Input')]), // typed: kept even with the same screen
      step(5, 'aaaaaaaaaaaaaaaa', [act('Tap')], true), // the trigger always stays
    ];
    expect(trimToStateChanges(path).map((s) => s.instruction)).toEqual(['step 1', 'step 4', 'step 5']);
    // Route-prefix steps (no source step) are never dropped.
    expect(
      trimToStateChanges([
        { ...path[0]!, source_step_id: null },
        { ...path[1]!, source_step_id: null },
      ]),
    ).toHaveLength(2);
  });
});

describe('repro plan preamble', () => {
  it('keeps the recorded sign-in (typed inputs) in front of a cut window and routes on from where it ends', () => {
    const action = fixtureSteps[1]!.substeps.find((x) => x.kind === 'action' && x.status === 'finished' && x.action_type)!;
    const at = (i: number, screen: string, instruction: string, types: string[] = ['Tap']): Step => ({
      ...fixtureSteps[1]!,
      id: `stp_pre${String(i).padStart(5, '0')}`,
      seq: i + 1,
      instruction,
      substeps: types.map((t, k) => ({ ...action, index: k, action_type: t, typed_text: t === 'Input' ? 'x' : null })),
      screen_at_capture: { ...fixtureSteps[1]!.screen_at_capture, screen_id: screen },
    });
    const typing = ['Tap', 'Input'];
    const signIn = [
      at(0, 'scr_auth0001', 'type email', typing),
      at(1, 'scr_auth0001', 'type password', typing),
      at(2, 'scr_board001', 'click Sign in'),
    ];
    const rest = Array.from({ length: 30 }, (_, i) => at(i + 3, 'scr_tasks001', `step ${i}`));
    const calls: unknown[] = [];
    const memory = {
      route: (q: unknown) => {
        calls.push(q);
        return {
          path: [
            { transition_id: 'trn_b0001', from_screen_id: 'scr_board001', to_screen_id: 'scr_tasks001', action: 'open Tasks', replay: [] },
          ],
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

    // A session just over the limit: the window starts at "type password". The email step goes in front, nothing is
    // routed, and the sign-in is replayed whole (it used to start at "type password" and never signed in).
    calls.length = 0;
    const short = buildReproPath([...signIn, ...rest.slice(0, MAX_REPRO_STEPS - 2)], memory as never);
    expect(short.slice(0, 3).map((p) => p.instruction)).toEqual(['type email', 'type password', 'click Sign in']);
    expect(short).toHaveLength(MAX_REPRO_STEPS + 1);
    expect(calls).toEqual([]);

    // The same sign-in form identified as another screen after the email was typed: the password step stays in.
    calls.length = 0;
    const split = [
      at(0, 'scr_auth0002', 'type email', typing),
      at(1, 'scr_auth0002', 'type password', typing),
      at(2, 'scr_board001', 'click Sign in'),
    ];
    const look = { ...at(-1, 'scr_auth0001', 'look'), tool: 'look' as const, substeps: [] };
    const p2 = buildReproPath([look, ...split, ...rest], memory as never);
    expect(p2.slice(0, 3).map((p) => p.instruction)).toEqual(['type email', 'type password', 'click Sign in']);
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

  // Fixed vectors, so only the rule under test decides.
  const unit = (i: number) => {
    const v = new Float32Array(384);
    v[i] = 1;
    return v;
  };
  const exportBug = {
    title: 'Export button does nothing',
    actual: 'Clicking Export on the report shows no file',
    expected: 'a CSV download',
  };
  const exportText = `${exportBug.title}. ${exportBug.actual}`;

  it('a one-word limit never matches by words alone (it would close every bug that mentions the word)', async () => {
    const table = new TableEmbedder(
      new Map([
        [exportText, unit(0)],
        ['Export', unit(1)],
      ]),
    );
    expect(await matchKnownLimit(table, ['Export'], exportBug, 0.9)).toBeNull();
  });

  it('a reworded limit matches by embedding, an unrelated one stays below the threshold', async () => {
    const reworded = 'Downloads are switched off in the hosted demo.';
    const unrelated = 'Password reset emails are not sent in demo mode.';
    const near = new Float32Array(384);
    near[0] = 0.95;
    near[2] = Math.sqrt(1 - 0.95 ** 2); // cosine 0.95 with the suspect
    const table = new TableEmbedder(
      new Map([
        [exportText, unit(0)],
        [reworded, near],
        [unrelated, unit(3)],
      ]),
    );
    const hit = await matchKnownLimit(table, [unrelated, reworded], exportBug, 0.9);
    expect(hit).toMatchObject({ limit: reworded, method: 'embedding' });
    expect(hit!.score).toBeCloseTo(0.95, 5);
    expect(await matchKnownLimit(table, [unrelated, reworded], exportBug, 0.96)).toBeNull();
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

describe('dedupe: only the same bug on the same trigger clusters (F20)', () => {
  /** A trigger step on the fixture session: its tool, Midscene action type and the element acted on. */
  function triggerStep(id: string, seq: number, tool: Step['tool'], action: string | null, element: string | null): Step {
    const base = fixtureSteps[5]!;
    const sub = SubStep.parse({
      index: 0,
      kind: 'action',
      status: 'finished',
      started_at: base.started_at,
      duration_ms: 1,
      action_type: action,
      locate_prompt: element,
    });
    const step: Step = { ...base, id, seq, tool, instruction: element ? `click ${element}` : tool, substeps: action ? [sub] : [] };
    t.ctl.store.putStep(step);
    return step;
  }
  // The acceptance pair (merged by the old cross-screen semantic rule): two change symptoms with the same
  // "remain the same / still" wording.
  const deleteBug = {
    title: 'Counts not updated after deleting a task from its detail page',
    actual: 'Board and Reports counts remain the same after the delete.',
    expected: 'Both counts drop by one.',
    symptom_check: 'Image 1 is before the delete, image 2 after: is the task count the same in both?',
    symptom_kind: 'change' as const,
  };
  const signOutBug = {
    title: 'Sign out does not sign the user out',
    actual: 'The header still shows the signed-in user after Sign out.',
    expected: 'The sign-in page.',
    symptom_check: 'Image 1 is before Sign out, image 2 after: is the user still signed in?',
    symptom_kind: 'change' as const,
  };
  const d = () => t.ctl.findingsFlow.dedupe;
  const get = (id: string) => t.ctl.findings.get(id);
  async function confirmed(over: Partial<SuspectReport>) {
    const f = await t.ctl.findings.storeSuspect(report(over));
    t.ctl.db.prepare("UPDATE findings SET status = 'confirmed' WHERE id = ?").run(f.id);
    clock.advance(1000);
    return f;
  }

  it('regression: the delete-counts bug and the sign-out bug never cluster', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const del = triggerStep('stp_trigdel01', 101, 'act', 'Tap', 'Delete button');
    const out = triggerStep('stp_trigout01', 102, 'act', 'Tap', 'Sign out menu item');
    const head = await confirmed({ ...deleteBug, step_id: del.id });
    // Different trigger screens: never a cluster, whatever the wording.
    const elsewhere = await t.ctl.findings.storeSuspect(report({ ...signOutBug, step_id: out.id, screen_id: 'scr_members' }));
    expect(await d().find(elsewhere, 0.92, get)).toBeNull();
    // Same screen, same step type (both taps), but another element: a change symptom is the reaction to its action.
    const here = await t.ctl.findings.storeSuspect(report({ ...signOutBug, step_id: out.id }));
    expect(here.screen_id).toBe(head.screen_id);
    expect(await d().find(here, 0.92, get)).toBeNull();
  });

  it('the same kind of effect is required: symptom kind and trigger step type', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const tap = triggerStep('stp_trigtap01', 103, 'act', 'Tap', 'Delete button');
    const scroll = triggerStep('stp_trigscr01', 104, 'scroll', null, null);
    await confirmed({ ...deleteBug, step_id: tap.id });
    // The same text, reported as a static symptom: another kind of effect.
    const asStatic = await t.ctl.findings.storeSuspect(report({ ...deleteBug, symptom_kind: 'static', step_id: tap.id }));
    expect(await d().find(asStatic, 0.92, get)).toBeNull();
    // The same text after a scroll: another trigger step type.
    const afterScroll = await t.ctl.findings.storeSuspect(report({ ...deleteBug, step_id: scroll.id }));
    expect(await d().find(afterScroll, 0.92, get)).toBeNull();
  });

  it('a real second sighting (same screen, trigger and symptom) still clusters; an unmerged pair never again', async () => {
    t.ctl.findings.flow = noopFindingsFlow;
    const tap = triggerStep('stp_trigtap02', 105, 'act', 'Tap', 'Delete button');
    const again = triggerStep('stp_trigtap03', 106, 'act', 'Tap', 'the Delete button');
    const head = await confirmed({ ...deleteBug, step_id: tap.id });
    const second = await t.ctl.findings.storeSuspect(report({ ...deleteBug, step_id: again.id }));
    expect(await d().find(second, 0.92, get)).toMatchObject({ original_id: head.id, rule: 'same_screen_symptom', score: 1 });
    t.ctl.findings.patch(second.id, { unmerged_from: [head.id] });
    expect(await d().find(get(second.id), 0.92, get)).toBeNull();
  });
});

describe('evidence and issue formatting', () => {
  const f: Finding = {
    ...b.findings.find((x) => x.status === 'filed')!,
    gate: { ...passGate!, passed: true, reason: null },
    occurrences: 3,
  };
  const ctx: IssueContext = {
    screen: 'Tasks › New task',
    area: 'Tasks',
    run: { id: 'run_tb0014', number: 14 },
    persona: 'Impatient power user',
    job_id: 'job_tb0014a',
    environment: {
      build_id: 'sample-app 1.4.2',
      data_seed: 'seed-1',
      fresh_app: true,
      app_clock: '2026-01-15T09:00:00.000Z',
      viewport: { width: 1280, height: 720, device_scale_factor: 1 },
      locale: 'en-US',
      timezone: 'UTC',
      platform: 'web',
      vision_model: 'Qwen/Qwen3-VL-8B-Instruct-FP8',
      vision_family: 'qwen3-vl',
      brain_model: 'sonnet',
      roverqa_version: '0.1.0',
    },
    screen_names: new Map(),
  };
  // The sample finding with recorded actions, as a real filing has them, before any repro cause analysis.
  const sample: Finding = {
    ...f,
    repro_analysis: null,
    repro_path: f.repro_path.map((s, i) => ({
      ...s,
      instruction: ['sign in with "{{cred:admin_email}}"', 'click "New task"', 'click "Save" with an empty title'][i] ?? s.instruction,
      expected_screen_id: i === 0 ? 'scr_tasks' : 'scr_newtask',
      expected_after: image,
      actions: [
        i === 0
          ? {
              action_type: 'Input',
              center: [640, 300],
              text: '{{cred:admin_email}}',
              key: null,
              scroll: null,
              locate_prompt: 'Email field',
            }
          : {
              action_type: 'Tap',
              center: [100 + i * 200, 80 + i * 10],
              text: null,
              key: null,
              scroll: null,
              locate_prompt: i === 1 ? 'New task button' : 'Save button',
            },
      ],
    })),
  };
  const ctxNames: IssueContext = {
    ...ctx,
    screen_names: new Map([
      ['scr_tasks', 'Tasks'],
      ['scr_newtask', 'Tasks › New task'],
    ]),
  };
  const plan = buildEvidence(sample, () => Buffer.from('png'), ctxNames, { pdf: new Uint8Array([1]) });
  const images = plan.images;
  const body = issueBody(
    sample,
    ctxNames,
    images,
    (p) => `https://github.com/example-org/sample-app/raw/0123abcd/${p}`,
    'rover-evidence@0123abcd',
    plan.pdf,
  );

  it('issue body matches the approved format (snapshot)', async () => {
    await expect(body).toMatchFileSnapshot('__snapshots__/issue-body.md');
  });
  it('names the screen once in the headline when the title already ends with it', () => {
    const slow = { ...sample, title: 'Slow response: "click Save" took 3.2 s on Tasks › New task' };
    const head = issueBody(slow, ctxNames, images, (p) => p).split('\n')[0]!;
    expect(head.split('Tasks › New task').length - 1).toBe(1);
    expect(issueBody(sample, ctxNames, images, (p) => p).split('\n')[0]).toContain(' on Tasks › New task');
  });
  it('the Duplicates line counts the merged sightings', () => {
    expect(body).not.toContain('Duplicates: none');
    expect(body).toContain('- Duplicates: 2 more reports of the same bug, merged into this one');
    expect(issueBody({ ...sample, occurrences: 1 }, ctxNames, images, (p) => p)).toContain('- Duplicates: none');
  });
  it('area labels keep non-Latin letters and fit GitHub label names (50 characters)', () => {
    expect(areaLabel('Paramètres du compte')).toBe('area:paramètres-du-compte');
    expect(areaLabel('Настройки')).toBe('area:настройки');
    const long = areaLabel('Account settings and billing history for every workspace member');
    expect(long.length).toBeLessThanOrEqual(50);
    expect(long).not.toMatch(/-$/);
  });
  describe('a body too long for GitHub', () => {
    const long = (n: number, word: string) => `${word} `.repeat(Math.ceil(n / (word.length + 1))).slice(0, n);
    const huge: Finding = {
      ...sample,
      expected: long(8_000, 'expected'),
      actual: long(70_000, 'actual'),
      repro_path: Array.from({ length: 25 }, (_, i) => ({
        ...sample.repro_path[1]!,
        instruction: `click "Item ${i}" ${long(250, 'then')}`,
        actions: Array.from({ length: 4 }, () => ({ ...sample.repro_path[1]!.actions![0]!, locate_prompt: long(250, 'button') })),
      })),
    };
    const link = (p: string) => `https://github.com/example-org/sample-app/raw/${'0'.repeat(40)}/${p}`;
    const out = issueBody(huge, ctxNames, images, link, 'rover-evidence@0123abcd', plan.pdf);

    it('is shortened under the limit and still has the steps and the Ids marker', () => {
      expect(out.length).toBeLessThanOrEqual(ISSUE_BODY_MAX);
      expect(out).toContain('### Steps to reproduce');
      expect(out).toContain(issueMarker(huge));
      expect(out).toContain(`(${link(`${evidenceDir(huge)}/report.md`)})`);
      expect(out).toMatch(/Shortened to fit GitHub's size limit/);
    });
    it('report.md on the evidence branch keeps the full text', () => {
      const report = buildEvidence(huge, () => Buffer.from('png'), ctxNames).files.find((x) => x.path.endsWith('/report.md'))!;
      expect(report.content.toString()).toContain(huge.actual.slice(10, 69_000));
    });
    it('a body that fits is not shortened', () => {
      expect(body).not.toMatch(/Shortened/);
    });
  });
  it('a backslash before a pipe in app text cannot split a table cell (CodeQL js/incomplete-sanitization)', () => {
    // Pipes that end a cell, the way GitHub reads a table row: a `\` escapes the next character, `\\` is one backslash.
    const cellBreaks = (row: string) => (row.match(/\\.|\|/g) ?? []).filter((t) => t === '|').length;
    const hostile = {
      ...ctxNames,
      screen: 'Orders \\| Archive',
      screen_names: new Map([
        ['scr_tasks', 'Tasks \\|'],
        ['scr_newtask', 'a\\\\|b'],
      ]),
    };
    const sampleHostile: Finding = {
      ...sample,
      repro_path: sample.repro_path.map((s) => ({
        ...s,
        actions: (s.actions ?? []).map((a) =>
          a.locate_prompt ? { ...a, locate_prompt: `${a.locate_prompt} \\| x` } : { ...a, text: 'p\\|q' },
        ),
      })),
    };
    const out = issueBody(sampleHostile, hostile, buildEvidence(sampleHostile, () => Buffer.from('png'), hostile).images, (p) => p);
    const rows = out.split('\n').filter((l) => l.startsWith('| '));
    const screen = rows.find((r) => r.startsWith('| Screen |'));
    expect(screen && cellBreaks(screen)).toBe(3);
    const subSteps = rows.filter((r) => /^\| \d+\.\d+ \|/.test(r));
    expect(subSteps.length).toBeGreaterThan(0);
    for (const r of subSteps) expect(cellBreaks(r), r).toBe(6);
    // Text that was already table-safe keeps its look.
    expect(body).toContain('| Screen | Tasks › New task |');
  });
  it('attention order: summary, facts, steps, expected, actual, one screenshot, then collapsed sections', () => {
    const at = (s: string) => body.indexOf(s);
    expect(body.startsWith('**')).toBe(true);
    const order = [
      '| Severity | S',
      '### Steps to reproduce',
      '### Expected',
      '### Actual',
      '![',
      '<summary><b>Evidence</b>',
      '<summary><b>For agents</b>',
      '<sub>Filed by Rover QA',
    ];
    for (let i = 1; i < order.length; i++) expect(at(order[i]!)).toBeGreaterThan(at(order[i - 1]!));
    const top = body.slice(0, at('<details>'));
    expect(top).not.toMatch(/\(\d+, \d+\)|finding_|run_tb|job_/); // no coordinates or ids above the fold
    expect(top.match(/!\[/g)).toHaveLength(1);
    expect(top).not.toContain('repro.pdf'); // the PDF link is evidence: collapsed
    expect(at('Full repro as PDF')).toBeGreaterThan(at('<summary><b>Evidence</b>'));
    expect(plan.files.map((f) => f.path)).toContain(`rover/${sample.id}/repro.pdf`);
    expect(body).toContain('| Reproduced | ');
    expect(body).toContain('| Found | run #14 · persona "Impatient power user" · ');
    expect(body).toContain('rover-evidence@0123abcd');
    expect(body).toContain("Add the label `rover:intended` and Rover won't report it again.");
  });
  // Found by redaction.fuzz.test.ts: an object without a prototype (Object.create(null), what some parsers build)
  // was passed through unmasked.
  it('masks objects without a prototype too', () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { instruction: 'type {{cred:pin}}' });
    expect(JSON.stringify(maskFinding({ steps: [bare] }))).not.toContain('{{cred:pin}}');
  });
  it('secrets are masked everywhere', () => {
    expect(maskSecrets('type {{cred:admin_password}} into "Password"')).toBe('type ‹secret› into "Password"');
    const g: Finding = {
      ...f,
      repro_path: [
        {
          ...f.repro_path[0]!,
          instruction: 'type {{cred:admin_password}} into the "Password" field',
          actions: [
            {
              ...(f.repro_path[0]!.actions?.[0] ?? { action_type: 'Input', locate_prompt: 'Password field' }),
              action_type: 'Input',
              text: '{{cred:admin_password}}',
            },
          ],
        },
      ],
    } as Finding;
    const out = issueBody(g, ctx, [], (p) => p) + replayYaml(g, ctx);
    expect(out).not.toContain('admin_password');
    expect(out).toContain('‹secret›');
    expect(out).toContain('the **Password** field');
  });
  it('typed values and labels are safe Markdown, whatever they contain', () => {
    // The live bug: the apostrophe closed the quote, so the bold ran into the middle of the name.
    expect(boldLabels('Type "Alex Morgan-O\'Neil" into "Full name"')).toBe("Type `Alex Morgan-O'Neil` into **Full name**");
    expect(boldLabels("click 'Save'")).toBe('click **Save**');
    expect(boldLabels("don't click “Delete”")).toBe("don't click **Delete**");
    expect(boldLabels('enter "<b>bold</b>" in Name')).toBe('enter `<b>bold</b>` in Name');
    expect(boldLabels('type "a`b``c" in Notes')).toBe('type ```a`b``c``` in Notes');
    expect(boldLabels('type "`x`" in Notes')).toBe('type `` `x` `` in Notes');
    expect(boldLabels('type "**not bold** | pipe" in Bio')).toBe('type `**not bold** | pipe` in Bio');
    expect(boldLabels('click "<img src=x>" then *star* _under_ [link](x)')).toBe(
      'click **&lt;img src=x&gt;** then \\*star\\* \\_under\\_ \\[link\\](x)',
    );
    // A recorded Input text is a typed value even without a typing verb.
    expect(boldLabels('Name: "Zoë *"', ['Zoë *'])).toBe('Name: `Zoë *`');
    expect(codeSpan('')).toBe('` `');
    expect(codeSpan('a\nb')).toBe('`a b`');
  });
  it('finds the typing verb right before a quote, in linear time on a long instruction', () => {
    expect(boldLabels('fill in "x" then search for "y"')).toBe('fill in `x` then search for `y`');
    expect(boldLabels(`click Save, then enter${' '.repeat(30)}"x"`)).toBe(`click Save, then enter${' '.repeat(30)}\`x\``);
    // The verb must be a word of its own, also where the look-back starts.
    expect(boldLabels(`${'a'.repeat(60)}retype "x"`)).toBe(`${'a'.repeat(60)}retype **x**`);
    // Hostile: thousands of quotes each preceded by a typing verb. Testing the whole prefix per quote was quadratic.
    const long = 'fill "a" '.repeat(20_000);
    const t0 = performance.now();
    const out = boldLabels(long);
    expect(out.startsWith('fill `a` fill `a`')).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
  it('nasty typed values keep the issue body intact (steps, tables, replay fence)', () => {
    const nasty = 'O\'Neil "**x**" `y` <b>z</b> | w ```';
    const g = {
      ...f,
      title: 'Name *field* <b>breaks</b>',
      repro_path: [
        {
          ...f.repro_path[0]!,
          instruction: `Type "${nasty}" into Full name`,
          expected_after: image,
          actions: [{ action_type: 'Input', center: [1, 2], text: nasty, key: null, scroll: null, locate_prompt: 'Full | name' }],
        },
      ],
    } as Finding;
    const out = issueBody(g, ctx, buildEvidence(g, () => Buffer.from('png'), ctx).images, (p) => p);
    expect(out).not.toContain('<b>breaks');
    expect(out).toContain('**Name \\*field\\* &lt;b&gt;breaks&lt;/b&gt;');
    const step = out.split('\n').find((l) => l.startsWith('1. '))!;
    expect(step).toBe(`1. Type \`\`\`\` O'Neil "**x**" \`y\` <b>z</b> | w \`\`\` \`\`\`\` into Full name`);
    // Table rows: pipes escaped, so the row keeps its 5 columns.
    const row = out.split('\n').find((l) => l.startsWith('| 1.1 |'))!;
    expect(row.split(/(?<!\\)\|/).length - 2).toBe(5);
    // The replay fence is longer than any backtick run in the YAML.
    expect(out).toContain('````yaml');
  });
  it('GitHub errors: readable, mapped per status, never a token', () => {
    const err = (status: number, body: string, path = '/repos/o/r/git/blobs') =>
      githubControlError(new GitHubError(status, path, body), 'o/r')!;
    expect(err(401, '{"message":"Bad credentials"}').message).toBe(
      'GitHub: the token for o/r was rejected (401 Bad credentials): reconnect GitHub in Settings → GitHub & issues, or set a new token',
    );
    expect(err(403, '{"message":"Resource not accessible by integration"}').message).toContain(
      'no permission on o/r while writing the evidence branch',
    );
    expect(err(403, '{"message":"API rate limit exceeded"}').message).toContain('rate limit');
    expect(err(404, '{"message":"Not Found"}', '/repos/o/r/issues').message).toContain('no access to o/r (404 while creating the issue)');
    expect(err(409, '{"message":"Git Repository is empty."}').message).toContain('the repository o/r is empty');
    expect(err(409, '{"message":"Git Repository is empty."}').code).toBe('unavailable');
    expect(err(422, '{"message":"Validation Failed"}', '/repos/o/r/issues').message).toBe(
      'GitHub: o/r rejected the request while creating the issue (422 Validation Failed)',
    );
    expect(err(502, 'bad gateway').message).toContain('retry in a minute');
    expect(githubControlError(new TypeError('fetch failed'), 'o/r')!.message).toContain("can't reach api.github.com");
    expect(githubControlError(new Error('other'), 'o/r')).toBeNull();
    expect(redactTokens('x ghs_abcdefghijklmnop y github_pat_11ABCDEFG_xyz Bearer abc.def-123456')).toBe(
      'x ‹token› y ‹token› Bearer ‹token›',
    );
    // Found by redaction.fuzz.test.ts: a token right after or before a letter or digit (a URL-encoded `=` is `%3D`)
    // didn't match the word boundaries and went through whole.
    expect(redactTokens('?access_token%3Dghs_abcdefghijklmnop&x=1')).toBe('?access_token%3D‹token›&x=1');
    expect(redactTokens('id:ghp_abcdefghijklmnop_2')).toBe('id:‹token›_2');
    expect(redactTokens(`v1.${'0a'.repeat(20)}0`)).not.toContain('0a'.repeat(20));
  });
  it('the client never puts its token into an error, even when GitHub echoes it', async () => {
    const token = 'plain-secret-value-123';
    const client = new GitHubClient(token, 'o/r', async () => ({
      status: 403,
      ok: false,
      json: async () => ({}),
      text: async () => JSON.stringify({ message: `token ${token} lacks scope` }),
    }));
    const e = await client.createIssue({ title: 't', body: 'b', labels: [] }).catch((x) => x);
    expect(e).toBeInstanceOf(GitHubError);
    expect(e.message).not.toContain(token);
    expect(githubControlError(e, 'o/r')!.message).not.toContain(token);
  });
  it('bundle skips missing blobs and always has replay + report', () => {
    const key = f.repro_attempts.find((a) => a.vision_check)?.vision_check?.image.sha256 ?? image.sha256;
    const ev = buildEvidence(f, (sha) => (sha === key ? Buffer.from('png') : null));
    expect(ev.files.map((x) => x.path)).toEqual([
      `rover/${f.id}/symptom.png`,
      `rover/${f.id}/replay.json`,
      `rover/${f.id}/replay.yaml`,
      `rover/${f.id}/report.md`,
    ]);
  });
  it('labels and title', () => {
    expect(issueLabels(['rover'], { severity: 'S2' }, 'Tasks › Board')).toEqual(['rover', 'severity:S2', 'area:tasks-board']);
    const flaky = {
      ...f,
      repro_attempts: f.repro_attempts.map((a, i) => ({ ...a, outcome: i === 0 ? ('reproduced' as const) : ('not_reproduced' as const) })),
    };
    expect(issueLabels(['rover'], flaky)).toContain('rover:flaky');
    expect(issueTitle({ title: 'x'.repeat(200), severity: 'S3' })).toHaveLength(90);
    expect(issueTitle({ title: 'Save does nothing when clicking Save.', severity: 'S2' }, 'Settings')).toBe(
      '[S2] Settings: save does nothing when clicking Save',
    );
    expect(issueTitle({ title: 'Settings: the toggle resets', severity: 'S4' }, 'Settings')).toBe('[S4] Settings: the toggle resets');
    expect(emptyContext().screen).toBeNull();
  });
});

describe('issue format after the repro cause analysis', () => {
  const base: Finding = { ...b.findings.find((x) => x.status === 'filed')!, repro_analysis: null };
  const step = (instruction: string, extra: Partial<ReproStep> = {}): ReproStep => ({
    instruction,
    transition_id: null,
    expected_screen_id: null,
    trigger: false,
    ...extra,
  });
  const full = [
    step('sign in with "{{cred:admin_email}}"', { role: 'preamble' }),
    step('open "Projects"', { role: 'step' }),
    step('click "Board" in the sidebar', { role: 'step' }),
    step('type "report" into the search box', { role: 'cause', relevance: 'verified', reason: 'an active search keeps the deleted task' }),
    step('click "Tasks" in the sidebar', { role: 'step' }),
    step('delete the first task', { role: 'trigger', trigger: true, relevance: 'verified' }),
  ];
  const short = [full[0]!, step('click "Board" in the sidebar', { role: 'route' }), full[3]!, full[5]!];
  const recorded = [
    step('sign in with "{{cred:admin_email}}"'),
    step('open "Projects"', { actions: [] }),
    step('click "Board" in the sidebar'),
    step('type "report" into the search box'),
    step('delete the first task', { trigger: true }),
  ];
  const analysis = (o: Partial<ReproAnalysis> = {}): ReproAnalysis => ({
    status: 'done',
    stage: null,
    layer: 'recorded',
    verified: true,
    flaky: false,
    cause: 'an active search keeps the deleted task',
    short_path: short,
    full_path: full,
    hypotheses: [],
    metrics: { replays: 6, analyses: 1, steps_before: full.length, steps_after: short.length },
    note: null,
    started_at: '2026-11-20T10:00:00.000Z',
    ended_at: '2026-11-20T10:20:00.000Z',
    ...o,
  });
  const analysed: Finding = { ...base, repro_path: recorded, repro_analysis: analysis() };

  it('issue body with a verified short path matches the approved format (snapshot)', async () => {
    const shown = issueView(analysed);
    const body = issueBody(
      shown,
      emptyContext(),
      [],
      (p) => `https://github.com/example-org/sample-app/raw/0123abcd/${p}`,
      'rover-evidence@0123abcd',
    );
    await expect(body).toMatchFileSnapshot('__snapshots__/issue-body-short-path.md');
    // Steps to reproduce: the short path; the full path collapsed, above the evidence, with the steps that matter marked.
    const at = (x: string) => body.indexOf(x);
    expect(at('4. Delete the first task')).toBeGreaterThan(at('### Steps to reproduce'));
    expect(
      at('_Shortest path, reproduced on every replay (Recorded cause: an active search keeps the deleted task): 4 steps instead of 6._'),
    ).toBeGreaterThan(at('4. Delete'));
    expect(at('<summary><b>Full path (6 steps)</b>: everything Rover did up to the trigger</summary>')).toBeGreaterThan(at('### Actual'));
    expect(at('<summary><b>Evidence</b>')).toBeGreaterThan(at('<b>Full path (6 steps)</b>'));
    expect(body).toContain('4. Type `report` into the search box _(cause, verified: an active search keeps the deleted task)_');
    expect(body).toContain('6. Delete the first task _(trigger, verified)_');
    expect(body).not.toContain('admin_email');
  });

  it('the issue shows the short path only when it is verified and no longer than the recorded path', () => {
    expect(issueView(analysed).repro_path).toBe(short);
    expect(showsShortPath(issueView(analysed))).toBe(true);
    // Flaky, unexplained, running, longer than the recorded path: the recorded path (no-op steps left out) stays.
    const cases: Partial<ReproAnalysis>[] = [
      { verified: false, flaky: true },
      { layer: 'unexplained', verified: false, short_path: full, cause: null },
      { status: 'running', layer: null },
      { short_path: [...full, ...full] },
    ];
    for (const o of cases) {
      const v = issueView({ ...analysed, repro_analysis: analysis(o) });
      expect(v.repro_path.map((x) => x.instruction)).toEqual(recorded.map((x) => x.instruction));
      expect(showsShortPath(v)).toBe(false);
    }
    expect(issueView(base).repro_path).toEqual(trimToStateChanges(base.repro_path));
  });

  it('one layer line under the steps; none while the analysis runs', () => {
    const line = (o: Partial<ReproAnalysis>) => reproLine(issueView({ ...analysed, repro_analysis: analysis(o) }));
    expect(line({ layer: 'unexplained', verified: false, short_path: full, cause: null })).toBe(
      '_Cause not found: Rover could not shorten this path, so it shows every step that reproduced the bug._',
    );
    expect(line({ verified: false, flaky: true })).toMatch(/^_A 4 steps path \(Recorded cause: .+\) reproduced only on some replays;/);
    expect(line({ layer: 'direct', cause: null, short_path: [...full, ...full] })).toBe(
      '_Repro layer: Direct. No shorter path than the one above._',
    );
    expect(line({ status: 'running', layer: null })).toBeNull();
    expect(reproLine(base)).toBeNull();
  });

  it('labels: the winning layer, flaky for a partial result, nothing while running', () => {
    expect(issueLabels(['rover'], analysed)).toContain('rover:repro-recorded');
    const flaky = issueLabels(['rover'], { ...analysed, repro_analysis: analysis({ verified: false, flaky: true }) });
    expect(flaky).toEqual(expect.arrayContaining(['rover:repro-recorded', 'rover:flaky']));
    expect(issueLabels(['rover'], { ...analysed, repro_analysis: analysis({ layer: 'unexplained', verified: false }) })).toContain(
      'rover:repro-unexplained',
    );
    expect(issueLabels(['rover'], { ...analysed, repro_analysis: analysis({ status: 'running', layer: null }) }).join()).not.toMatch(
      /rover:repro-/,
    );
  });

  it('no "Full path" section when the steps already are the full path', () => {
    expect(fullPathSection({ ...analysed, repro_path: full })).toBeNull();
    expect(fullPathSection(base)).toBeNull();
  });

  it('the filing note survives a body rewrite', () => {
    const body = issueBody(issueView(base), emptyContext(), [], (p) => p);
    expect(filingNote(body)).toBeNull();
    expect(filingNote(withNote(body, 'Seen on staging too.\nAsk the web team.'))).toBe('Seen on staging too.\nAsk the web team.');
  });

  it('reads the filing note the way it is written: a quote block after a blank line, at the end', () => {
    expect(filingNote('Intro\n\n> one\n> two\n\n<details>x')).toBe('one\ntwo');
    expect(filingNote('Intro\n\n> one\n>  two  \n  \n\n<details>x')).toBe('one\n two');
    expect(filingNote('Intro\n\n> a\n\n> b\n<details>')).toBe('b');
    expect(filingNote('\n\n> only\n<details>')).toBe('only');
    // Not a note: no blank line before the quote, quote not at the end, or `>` without a space.
    expect(filingNote('Intro\n> one\n<details>')).toBeNull();
    expect(filingNote('\n> one\n<details>')).toBeNull();
    expect(filingNote('Intro\n\n> one\nafter\n<details>')).toBeNull();
    expect(filingNote('Intro\n\n>one\n<details>')).toBeNull();
    expect(filingNote('no details at all\n\n> note')).toBe('note');
  });

  it('reading the filing note stays linear on a hostile issue body (CodeQL js/redos)', () => {
    // An issue body is anyone's text: a long run of "> " that doesn't end the head used to backtrack exponentially.
    const body = `x\n\n> ${'> '.repeat(50_000)}\u0000y\nmore\n<details>`;
    const t0 = performance.now();
    expect(filingNote(body)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(200);
  });

  describe('updating a filed issue', () => {
    const project = { ...b.project, github: { ...b.project.github!, token_ref: 'env:T', labels: ['rover'] } };
    const setup = (body: string, labels: string[]) => {
      const gh = new GitHubMock();
      gh.issues.push({ number: 1, title: 't', body, labels, state: 'open' });
      const filer = new IssueFiler({
        github: { client: (g) => new GitHubClient('test-token', g.repo, gh.fetch), forTarget: async () => ({}) as never },
        readBlob: () => Buffer.from('png'),
        now: () => new Date('2026-11-25T10:00:00.000Z'),
      });
      return { gh, filer };
    };
    const issue = { ...base.issue!, number: 1 };

    it('unexplained: only the label changes, the older layer label goes, labels people added stay', async () => {
      const { gh, filer } = setup('the old body', ['rover', 'rover:repro-direct', 'team:web']);
      const f = { ...analysed, issue, repro_analysis: analysis({ layer: 'unexplained', verified: false, short_path: full, cause: null }) };
      expect(await filer.updateRepro(project, f)).toBeNull();
      expect(gh.issues[0]!.body).toBe('the old body');
      expect(gh.issues[0]!.labels).toEqual(expect.arrayContaining(['rover', 'team:web', 'rover:repro-unexplained']));
      expect(gh.issues[0]!.labels).not.toContain('rover:repro-direct');
      expect(gh.comments).toEqual([]);
      expect(gh.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issues'))).toEqual([]);
    });

    it('a verified shorter path: new evidence commit, same issue, note kept, one comment', async () => {
      const { gh, filer } = setup(
        withNote(
          issueBody(issueView(base), emptyContext(), [], (p) => p),
          'Seen on staging too.',
        ),
        ['rover'],
      );
      const link = await filer.updateRepro(project, { ...analysed, issue });
      expect(link).toMatchObject({ number: 1, evidence_commit_sha: gh.refs.get(project.github.evidence_branch) });
      expect(gh.issues).toHaveLength(1);
      expect(gh.issues[0]!.body).toContain('_Shortest path, reproduced on every replay');
      expect(gh.issues[0]!.body).toContain('> Seen on staging too.');
      expect(gh.issues[0]!.labels).toContain('rover:repro-recorded');
      expect(gh.comments).toHaveLength(1);
      expect(gh.comments[0]!.body).toMatch(/^Rover found a shorter path .*: 4 steps instead of 6\./);
    });

    it('not filed or not analysed: nothing to do, no GitHub call', async () => {
      const { gh, filer } = setup('x', []);
      expect(await filer.updateRepro(project, { ...analysed, issue: null })).toBeNull();
      expect(await filer.updateRepro(project, { ...base, issue })).toBeNull();
      expect(gh.calls).toEqual([]);
    });
  });

  describe('credential names stay out of everything filed', () => {
    const project = { ...b.project, github: { ...b.project.github!, token_ref: 'env:T', labels: ['rover'] } };
    // The name in any form the output may carry it: as written, or with `_` escaped for markdown.
    const LEAK = /\{\{cred:|admin\\?_email|admin\\?_password/;
    const ref = (name: string) => `{{cred:${name}}}`;
    const leaky: Finding = {
      ...analysed,
      issue: null,
      title: `Sign-in as ${ref('admin_email')} shows an empty board`,
      expected: `The board for ${ref('admin_email')}`,
      actual: `An empty board after typing ${ref('admin_password')}`,
      reported_steps: `sign in with ${ref('admin_email')}`,
      symptom_check: `Is the board for ${ref('admin_email')} empty?`,
    };
    const setup = () => {
      const gh = new GitHubMock();
      const pdfInputs: string[] = [];
      const filer = new IssueFiler({
        github: { client: (g) => new GitHubClient('test-token', g.repo, gh.fetch), forTarget: async () => ({}) as never },
        readBlob: () => Buffer.from('png'),
        now: () => new Date('2026-11-25T10:00:00.000Z'),
        reproPdf: async (f) => {
          pdfInputs.push(JSON.stringify(f));
          return { bytes: new Uint8Array([1, 2, 3]) };
        },
      });
      return { gh, filer, pdfInputs };
    };
    const ctx: IssueContext = { ...emptyContext(), screen: 'Board' };

    it('the issue title', async () => {
      const { gh, filer } = setup();
      await filer.file(project, leaky, null, ctx);
      expect(gh.issues).toHaveLength(1);
      expect(gh.issues[0]!.title).toContain('‹secret›');
      expect(gh.issues[0]!.title).not.toMatch(LEAK);
      expect(issueTitle(leaky, 'Board')).not.toMatch(LEAK);
    });

    it('the issue body, the filing note and the report and replay files', async () => {
      const { gh, filer } = setup();
      await filer.file(project, leaky, `Also seen with ${ref('admin_password')}.`, ctx);
      expect(gh.issues[0]!.body).toContain('‹secret›');
      expect(gh.issues[0]!.body).not.toMatch(LEAK);
      const files = gh.filesAt(gh.refs.get(project.github.evidence_branch)!);
      for (const [path, content] of files)
        if (!path.endsWith('.png') && !path.endsWith('.pdf')) expect(content.toString()).not.toMatch(LEAK);
    });

    it('the evidence commit messages', async () => {
      const { gh, filer } = setup();
      const link = await filer.file(project, leaky, null, ctx);
      await filer.updateRepro(project, { ...leaky, issue: link }, ctx);
      const messages = [...gh.commits.values()].map((c) => c.message);
      expect(messages.length).toBeGreaterThanOrEqual(2);
      for (const m of messages) expect(m).not.toMatch(LEAK);
    });

    it('a long finding is filed with a body GitHub accepts', async () => {
      const { gh, filer } = setup();
      await filer.file(project, { ...leaky, actual: 'too much text '.repeat(6_000) }, null, ctx);
      expect(gh.issues[0]!.body.length).toBeLessThanOrEqual(65_536);
    });

    it('a filing note too long for an issue fails before any evidence is committed', async () => {
      const { gh, filer } = setup();
      const err = await filer.file(project, leaky, 'note '.repeat(14_000), ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ControlError);
      expect((err as ControlError).message).toMatch(/too long for a GitHub issue.*shorten the note/);
      expect(gh.commits.size).toBe(0);
      expect(gh.issues).toHaveLength(0);
    });

    it('the repro PDF committed with the evidence', async () => {
      const { filer, pdfInputs } = setup();
      await filer.file(project, leaky, null, ctx);
      expect(pdfInputs).toHaveLength(1);
      expect(pdfInputs[0]).not.toMatch(LEAK);
    });

    it('the "seen again" and shorter-path comments', async () => {
      const { gh, filer } = setup();
      const link = await filer.file(project, leaky, null, ctx);
      await filer.updateRepro(project, { ...leaky, issue: link }, ctx);
      await filer.seenAgain(project, { ...leaky, issue: link }, { ...leaky, id: 'fnd_dup00001' }, {
        seen_again_throttle_hours: 24,
      } as never);
      expect(gh.comments).toHaveLength(2);
      for (const c of gh.comments) expect(c.body).not.toMatch(LEAK);
    });
  });
});
