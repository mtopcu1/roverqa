// A verification job replays one strategy of an engine's plan on a fresh app per attempt and reports each attempt
// (`verify.attempt`) and each replayed step (`action.fact` with the plan's id). A scripted app, a fake link and a
// mocked vision stand in for the browser, control and the model; each attempt outcome has a test.
import {
  ActionFact,
  type JobAssignment,
  type ReplayAction,
  type ReproStep,
  VerifyAttempt,
  type VerifyCondition,
  VerifyPlan,
} from '@roverqa/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { perceptualHash } from '../src/image/png.js';
import { JobRunner } from '../src/job.js';
import { markOwnAppUsed, NO_FRESH_APP } from '../src/verify/fresh.js';
import { type VerifyDeps, VerifyRunner } from '../src/verify/runner.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';

let answer: 'yes' | 'no' = 'yes';
let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision(() => JSON.stringify({ answer, explanation: `the model said ${answer}` })).start();
});
afterAll(() => vision.stop());
beforeEach(() => {
  answer = 'yes';
  markOwnAppUsed(false);
});

const RECT = { left: 130, top: 40, width: 20, height: 20 };

/** A scripted app: Menu → list, Edit → dialog (after `ignoreFirst` ignored clicks), Close → list. */
class App extends FakeHands {
  override readonly viewport = { width: 1280, height: 720 };
  clicks = 0;
  constructor(private readonly o: { ignoreFirst?: number; editTo?: Buffer } = {}) {
    super(SCREENS.detail, []);
    this.locations = ['Menu', 'Edit', 'Close', 'Board'].map((match) => ({ match, rect: RECT }));
  }
  async perform(a: ReplayAction): Promise<void> {
    const p = a.locate_prompt ?? '';
    if (p.includes('Menu')) this.current = SCREENS.list;
    if (p.includes('Close')) this.current = SCREENS.list;
    if (p.includes('Edit') && this.clicks++ >= (this.o.ignoreFirst ?? 0)) this.current = this.o.editTo ?? SCREENS.dialog;
  }
}

const click = (target: string, o: Partial<ReproStep> = {}): ReproStep => ({
  instruction: `click ${target}`,
  transition_id: null,
  expected_screen_id: null,
  trigger: false,
  actions: [{ action_type: 'Tap', center: [9, 9], text: null, key: null, scroll: null, locate_prompt: target }],
  ...o,
});

const LIST = { screen_id: null, name: 'List', phash: perceptualHash(SCREENS.list) };

function plan(
  o: {
    conditions?: VerifyCondition[];
    setup?: ReproStep[];
    path?: ReproStep[];
    attempts?: number;
    limits?: object;
    from?: typeof LIST;
  } = {},
) {
  return VerifyPlan.parse({
    id: 'plan-test0001',
    finding_id: 'fnd_test0001',
    lead_id: null,
    oracle_layer: 'intuition',
    target: {
      project_id: 'prj_test0001',
      url: null,
      reset: { url: null, command: 'true' },
      viewport: { width: 1280, height: 720, device_scale_factor: 1 },
      app_version: null,
    },
    setup: o.setup ?? [click('Menu', { role: 'preamble' })],
    trigger: { steps: [click('Edit', { trigger: true, role: 'trigger' })], from_screen: o.from ?? LIST },
    strategies: [{ kind: 'shortened_full_path', path: o.path ?? [click('Board')], attempts: o.attempts ?? 2, confirm_min: 1 }],
    conditions: o.conditions ?? [{ kind: 'before_after', outcome: 'exit', region: null, description: 'the dialog opens' }],
    limits: { deadline_at: '2099-01-01T00:00:00.000Z', max_host_load: null, ...o.limits },
    created_at: '2026-11-30T10:00:00.000Z',
  });
}

function runner(link: FakeLink, p: VerifyPlan, o: Partial<VerifyDeps> & { app?: () => App } = {}) {
  const a = assignment('http://127.0.0.1:9/v1');
  const asg = {
    ...a,
    job: { ...a.job, kind: 'repro' as const, run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: null,
    verify: { plan: p, strategy: 0 },
  } satisfies JobAssignment;
  let t = 0;
  return new VerifyRunner({
    assignment: asg,
    link,
    agentId: 'agt_mock0001',
    vision: new VisionClient(visionEndpoint(vision.url)),
    makeHands: async () => (o.app ?? (() => new App()))(),
    resetApp: async () => {},
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    hostLoad: () => 0.4,
    ...o,
  });
}

const attempts = (link: FakeLink) => (link.of('verify.attempt') as { attempt: unknown }[]).map((x) => VerifyAttempt.parse(x.attempt));
const facts = (link: FakeLink) => (link.of('action.fact') as { fact: unknown }[]).map((x) => ActionFact.parse(x.fact));
const status = (link: FakeLink) => (link.of('job.status') as { status: string }[]).map((s) => s.status);

describe('verification runner', () => {
  it('reproduced: every condition met, frames stored, host load recorded, one fact per replayed step with the plan id', async () => {
    const link = new FakeLink();
    const r = await runner(
      link,
      plan({
        conditions: [
          { kind: 'before_after', outcome: 'exit', region: null, description: 'the dialog opens' },
          { kind: 'visual_question', question: 'Is the edit dialog open?', symptom_kind: 'static' },
        ],
      }),
    ).run();
    expect(r.status).toBe('completed');
    expect(r.detail).toBe('2/2 attempts reproduced');
    expect(status(link)).toEqual(['running', 'completed']);
    const at = attempts(link);
    expect(at.map((x) => [x.index, x.outcome, x.reached_trigger, x.reason_code, x.strategy_kind])).toEqual([
      [0, 'reproduced', true, null, 'shortened_full_path'],
      [1, 'reproduced', true, null, 'shortened_full_path'],
    ]);
    const first = at[0]!;
    expect(first.observed.conditions.map((c) => [c.kind, c.met, c.measured])).toEqual([
      ['before_after', true, 'exit'],
      ['visual_question', true, 'yes'],
    ]);
    expect(first.host_load).toBe(0.4);
    for (const ref of [first.evidence.before!, first.evidence.after!, ...first.evidence.frames])
      expect(link.blobs.has(ref.sha256)).toBe(true);
    // Setup, path and trigger: three facts per attempt, numbered per fresh browser, all with the plan id.
    const f = facts(link);
    expect(f.map((x) => [x.attempt, x.seq, x.plan_id, x.source])).toEqual([
      [0, 1, 'plan-test0001', 'replay'],
      [0, 2, 'plan-test0001', 'replay'],
      [0, 3, 'plan-test0001', 'replay'],
      [1, 1, 'plan-test0001', 'replay'],
      [1, 2, 'plan-test0001', 'replay'],
      [1, 3, 'plan-test0001', 'replay'],
    ]);
    expect(first.observed.fact_id).toBe(f[2]!.id);
    expect(first.observed.timings).toEqual(f[2]!.timestamps);
  });

  it('not_reproduced: a condition seen not met; a different change is a near miss', async () => {
    const link = new FakeLink();
    await runner(
      link,
      plan({ attempts: 1, conditions: [{ kind: 'before_after', outcome: 'inert', region: null, description: 'nothing happens' }] }),
    ).run();
    const near = new FakeLink();
    await runner(
      near,
      plan({ attempts: 1, conditions: [{ kind: 'before_after', outcome: 'local', region: null, description: 'a local change' }] }),
    ).run();
    const [a] = attempts(link);
    expect([a!.outcome, a!.near_miss ?? false, a!.observed.conditions[0]!.measured]).toEqual(['not_reproduced', false, 'exit']);
    expect(attempts(near)[0]).toMatchObject({ outcome: 'not_reproduced', near_miss: true });
  });

  it('a vision "no" is not_reproduced', async () => {
    answer = 'no';
    const link = new FakeLink();
    await runner(
      link,
      plan({ attempts: 1, conditions: [{ kind: 'visual_question', question: 'Is the dialog broken?', symptom_kind: 'static' }] }),
    ).run();
    expect(attempts(link)[0]).toMatchObject({ outcome: 'not_reproduced', observed: { conditions: [{ met: false, measured: 'no' }] } });
  });

  it('a setup step that breaks reports where, before the trigger', async () => {
    const link = new FakeLink();
    await runner(link, plan({ attempts: 1, setup: [click('Missing thing', { role: 'preamble' })] })).run();
    const [a] = attempts(link);
    expect([a!.outcome, a!.reached_trigger, a!.reason_code]).toEqual(['inconclusive', false, 'path_broken']);
    expect(a!.reason).toMatch(/^setup broke at step 1 \(click Missing thing\)/);
    // The failed step still sends its fact, without an after frame.
    expect(facts(link).map((f) => [f.act_status, f.after])).toEqual([['failed', null]]);
  });

  it('a path step that breaks reports its index in the attempt', async () => {
    const link = new FakeLink();
    await runner(link, plan({ attempts: 1, path: [click('Board'), click('Nowhere')] })).run();
    expect(attempts(link)[0]!.reason).toMatch(/^path broke at step 3 \(click Nowhere\)/);
  });

  it('on another screen before the trigger: wrong_screen, the trigger is not performed', async () => {
    const link = new FakeLink();
    const app = new App();
    await runner(link, plan({ attempts: 1, from: { screen_id: null, name: 'Detail', phash: perceptualHash(SCREENS.detail) } }), {
      app: () => app,
    }).run();
    expect(attempts(link)[0]).toMatchObject({ outcome: 'inconclusive', reason_code: 'wrong_screen', reached_trigger: false });
    expect(attempts(link)[0]!.reason).toContain('(Detail)');
    expect(app.clicks).toBe(0);
  });

  it('without a reset the own app is fresh once; the next attempt is app_unavailable', async () => {
    const link = new FakeLink();
    const p = plan();
    const noReset = VerifyPlan.parse({ ...p, target: { ...p.target, reset: { url: null, command: null } } });
    await runner(link, noReset, { ownApp: true }).run();
    expect(attempts(link).map((a) => [a.outcome, a.reason_code])).toEqual([
      ['reproduced', null],
      ['inconclusive', 'app_unavailable'],
    ]);
    expect(attempts(link)[1]!.reason).toBe(NO_FRESH_APP);
  });

  it('a reset that fails: app_unavailable with its reason', async () => {
    const link = new FakeLink();
    await runner(link, plan({ attempts: 1 }), {
      resetApp: async () => {
        throw new Error('connection refused');
      },
    }).run();
    expect(attempts(link)[0]).toMatchObject({ outcome: 'inconclusive', reason_code: 'app_unavailable' });
    expect(attempts(link)[0]!.reason).toContain('connection refused');
  });

  it('past the deadline no attempt starts: one says so', async () => {
    const link = new FakeLink();
    const r = await runner(link, plan({ attempts: 3, limits: { deadline_at: '2000-01-01T00:00:00.000Z' } })).run();
    expect(attempts(link).map((a) => a.reason_code)).toEqual(['deadline']);
    expect(r.status).toBe('completed');
  });

  it('more steps than the plan allows: path_broken before the app is touched', async () => {
    const link = new FakeLink();
    await runner(link, plan({ attempts: 1, limits: { max_steps: 2 } })).run();
    expect(attempts(link)[0]).toMatchObject({ reason_code: 'path_broken', reached_trigger: false });
  });

  it('a reproduction on a busy host is host_busy', async () => {
    const link = new FakeLink();
    await runner(link, plan({ attempts: 1, limits: { max_host_load: 1 } }), { hostLoad: () => 3 }).run();
    expect(attempts(link)[0]).toMatchObject({ outcome: 'inconclusive', reason_code: 'host_busy', host_load: 3 });
  });

  it('ignores the first click: a second click on the same element, only for that kind', async () => {
    const rt = (expect_: 'first_click' | 'no_reaction'): VerifyCondition => ({
      kind: 'response_time',
      expect: expect_,
      slow_response_ms: 3000,
      grace_ms: 2000,
      check_ms: 100,
    });
    const link = new FakeLink();
    const app = new App({ ignoreFirst: 1 });
    await runner(link, plan({ attempts: 1, conditions: [rt('first_click')] }), { app: () => app }).run();
    expect(app.clicks).toBe(2);
    const [c] = attempts(link)[0]!.observed.conditions;
    expect([attempts(link)[0]!.outcome, c!.met]).toEqual(['reproduced', true]);
    expect(c!.detail).toMatch(/second click did/);

    const once = new App({ ignoreFirst: 1 });
    const l2 = new FakeLink();
    await runner(l2, plan({ attempts: 1, conditions: [rt('no_reaction')] }), { app: () => once }).run();
    expect(once.clicks).toBe(1);
    expect(attempts(l2)[0]).toMatchObject({ outcome: 'reproduced', observed: { conditions: [{ met: true, measured: null }] } });
  });

  it('a normal first click is not_reproduced for first_click', async () => {
    const link = new FakeLink();
    await runner(
      link,
      plan({
        attempts: 1,
        conditions: [{ kind: 'response_time', expect: 'first_click', slow_response_ms: 3000, grace_ms: 2000, check_ms: 100 }],
      }),
    ).run();
    expect(attempts(link)[0]).toMatchObject({ outcome: 'not_reproduced', observed: { conditions: [{ met: false }] } });
  });

  it('an action pair: the second action runs after the trigger and its relation is checked', async () => {
    const link = new FakeLink();
    const pair = (relation: string): VerifyCondition =>
      ({
        kind: 'action_pair',
        rule_id: 'p-undo',
        second: [click('Close')],
        relation,
        description: 'closing returns to the list',
      }) as VerifyCondition;
    await runner(link, plan({ attempts: 1, conditions: [pair('returns_to_start')] })).run();
    // Close went back to the list: the relation held, no bug.
    expect(attempts(link)[0]).toMatchObject({ outcome: 'not_reproduced', observed: { conditions: [{ met: false }] } });
    expect(attempts(link)[0]!.evidence.frames).toHaveLength(1);
    expect(facts(link)).toHaveLength(4);
  });

  it('rules and unknown condition kinds stay undecided on the agent: inconclusive, never reproduced', async () => {
    const link = new FakeLink();
    await runner(
      link,
      plan({
        attempts: 1,
        conditions: [
          { kind: 'before_after', outcome: 'exit', region: null, description: 'the dialog opens' },
          { kind: 'rule', rule_id: 'r-count', limit: null, region: null },
          { kind: 'state_diff', anything: 1 } as VerifyCondition,
        ],
      }),
    ).run();
    const [a] = attempts(link);
    expect(a!.observed.conditions.map((c) => [c.kind, c.met])).toEqual([
      ['before_after', true],
      ['rule', null],
      ['state_diff', null],
    ]);
    expect([a!.outcome, a!.reason_code, a!.reached_trigger]).toEqual(['inconclusive', 'error', true]);
  });

  it('a stop ends the job cancelled after the attempt in progress', async () => {
    const link = new FakeLink();
    let stopped = false;
    const r = await runner(link, plan({ attempts: 3 }), {
      isStopped: () => stopped,
      app: () => {
        stopped = true;
        return new App();
      },
    }).run();
    expect(r.status).toBe('cancelled');
    expect(attempts(link)).toHaveLength(1);
    expect(attempts(link)[0]).toMatchObject({ reason_code: 'job_lost', reached_trigger: false });
  });
});

describe('a verification job in the job runner', () => {
  it('runs without the Claude CLI (no brain) and reports every attempt', async () => {
    const link = new FakeLink();
    const a = assignment(vision.url);
    const asg: JobAssignment = {
      ...a,
      job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
      repro: null,
      verify: { plan: plan({ attempts: 2 }), strategy: 0 },
      // A real clock here: short waits.
      timeouts: { ...a.timeouts, grace_ms: 100, settle_ms: 0 },
    };
    let resets = 0;
    const r = await new JobRunner({
      assignment: asg,
      link,
      agentId: 'agt_mock0001',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: '/nonexistent/claude',
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => new App(),
      resetApp: async () => {
        resets++;
      },
      vision: new VisionClient(a.vision.insight),
      env: { PATH: '/nonexistent-bin' },
    }).run();
    expect(r).toMatchObject({ status: 'completed', detail: '2/2 attempts reproduced' });
    expect(resets).toBe(2);
    expect(attempts(link)).toHaveLength(2);
    expect(link.durable[0]!.type).toBe('job.accepted');
  }, 20_000);
});
