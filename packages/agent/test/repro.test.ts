// Repro jobs with a scripted fake driver (no browser, no model): deterministic replay, the AI-step fallback when
// the replay breaks, the brain fallback, and the symptom check per attempt.
import { type JobAssignment, ReproAttempt, type ReproStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { buildSystemPrompt } from '../src/brain/prompt.js';
import { imageRefFor, perceptualHash, pngSize } from '../src/image/png.js';
import { runSuspectGate, symptomCrop } from '../src/repro/gate.js';
import { quietLink } from '../src/repro/index.js';
import { parseScrollInstruction, type ReplayDriver, substituteCredentials } from '../src/repro/replay.js';
import { type BrainRepro, ReproRunner, SIGN_IN_FAILED, WRONG_SCREEN } from '../src/repro/runner.js';
import type { VisionCaller } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS } from './helpers/fixtures.js';

const { list, detail, dialog } = SCREENS;
const tap = (x: number) => ({
  action_type: 'Tap',
  center: [x, 10] as [number, number],
  text: null,
  key: null,
  scroll: null,
  locate_prompt: `thing ${x}`,
});

/** Path: list → (tap 1) detail → (type) detail → (tap 3) dialog = trigger. */
function plan(): ReproStep[] {
  return [
    {
      instruction: 'open the first task',
      transition_id: null,
      expected_screen_id: null,
      trigger: false,
      actions: [tap(1)],
      expected_phash: perceptualHash(detail),
    },
    {
      instruction: 'type the title',
      transition_id: null,
      expected_screen_id: null,
      trigger: false,
      actions: [{ action_type: 'Input', center: [5, 5], text: '{{cred:demo-user}}', key: null, scroll: null, locate_prompt: 'title' }],
      expected_phash: perceptualHash(detail),
    },
    { instruction: 'click Save', transition_id: null, expected_screen_id: null, trigger: true, actions: [tap(3)], expected_phash: null },
  ];
}

/** Driver whose recorded taps move between canned screens; `brokenTap` lands on the wrong screen. */
class FakeDriver extends FakeHands implements ReplayDriver {
  performed: string[] = [];
  constructor(private readonly brokenTap: number | null = null) {
    super(list, [{ after: detail }, { after: detail }, { after: dialog }]);
    // Content descriptions → where they are found now (centres x = 1, 3 and 5).
    this.locations = [
      { match: 'thing 1', rect: { left: 0, top: 0, width: 3, height: 20 } },
      { match: 'thing 3', rect: { left: 2, top: 0, width: 3, height: 20 } },
      { match: 'title', rect: { left: 4, top: 0, width: 3, height: 10 } },
    ];
  }
  async perform(a: Parameters<ReplayDriver['perform']>[0], creds: Parameters<ReplayDriver['perform']>[1]): Promise<void> {
    this.performed.push(a.action_type === 'Input' ? `type ${substituteCredentials(a.text ?? '', creds)}` : `tap ${a.center![0]}`);
    if (a.action_type === 'Tap' && a.center![0] === this.brokenTap) {
      this.current = list; // a missed click: nothing happened
      return;
    }
    // Taps only work from the screen they were recorded on: after a miss the path stays off.
    if (a.action_type === 'Tap' && a.center![0] === 1 && this.current === list) this.current = detail;
    else if (a.action_type === 'Tap' && a.center![0] === 3 && this.current === detail) this.current = dialog;
  }
}

/** Scripted answers in order, or 'auto': "yes" exactly when the image is the dialog screen (the symptom). */
function vision(answers: ('yes' | 'no')[] | 'auto'): VisionCaller & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    endpoint: assignment('http://127.0.0.1:9/v1').vision.insight,
    async call(img, prompt) {
      prompts.push(prompt);
      const answer = answers === 'auto' ? (img.equals(dialog) ? 'yes' : 'no') : (answers.shift() ?? 'no');
      return {
        text: JSON.stringify({ answer, explanation: `said ${answer}` }),
        reasoning: null,
        usage: { input: 900, output: 10 },
        ms: 3,
        model: 'm',
      };
    },
  };
}

function reproAssignment(over: Partial<NonNullable<JobAssignment['repro']>> = {}): JobAssignment {
  const a = assignment('http://127.0.0.1:9/v1');
  return {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: {
      finding_id: 'fnd_test0001',
      path: plan(),
      symptom_check: 'Does the dialog show an error?',
      crop_hint: null,
      attempts: 3,
      purpose: 'confirm',
      hypothesis_id: null,
      reset: { url: null, command: null },
      title: 't',
      expected: 'e',
      actual: 'a',
      reported_steps: 's',
      ...over,
    },
  };
}

function setup(opts: {
  answers: ('yes' | 'no')[] | 'auto';
  drivers: () => FakeDriver;
  brain?: BrainRepro;
  repro?: Partial<NonNullable<JobAssignment['repro']>>;
  /** vision_cost.symptom_decision_on_full (default true). */
  decisionOnFull?: boolean;
  clock?: { t: number };
}) {
  const link = new FakeLink();
  const made: FakeDriver[] = [];
  let resets = 0;
  const v = vision(opts.answers);
  const assignment = reproAssignment(opts.repro);
  if (opts.decisionOnFull === false) assignment.vision.cost.symptom_decision_on_full = false;
  const clock = opts.clock ?? { t: 0 };
  const runner = new ReproRunner({
    assignment,
    link,
    agentId: 'agt_mock0001',
    vision: v,
    makeHands: async () => {
      const d = opts.drivers();
      made.push(d);
      return d;
    },
    resetApp: async () => {
      resets++;
    },
    brain: opts.brain ?? null,
    // The grace waits run on a fake clock.
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  });
  return { runner, link, made, resets: () => resets, vision: v, clock };
}

describe('repro runner', () => {
  it('replays the recorded actions on a fresh app per attempt and checks the symptom each time', async () => {
    // Each "yes" is compared with the screen before the trigger ("no" there = caused by the trigger).
    const t = setup({ answers: ['yes', 'no', 'yes', 'no', 'no'], drivers: () => new FakeDriver() });
    const r = await t.runner.run();
    expect(r).toMatchObject({ status: 'completed', detail: '2/3 attempts reproduced' });
    expect(t.resets()).toBe(3);
    expect(t.made).toHaveLength(3);
    expect(t.made.every((d) => d.closed)).toBe(true);
    // Exact inputs, credentials substituted at typing time; no model-driven acts.
    expect(t.made[0]!.performed).toEqual(['tap 1', 'type s3cret-pass', 'tap 3']);
    expect(t.made[0]!.acts).toEqual([]);
    const results = t.link.of('repro.result') as { attempt: unknown }[];
    expect(results.map((x) => ReproAttempt.parse(x.attempt))).toMatchObject([
      { index: 0, mode: 'replay', outcome: 'reproduced', vision_check: { answer: 'yes', question: 'Does the dialog show an error?' } },
      { index: 1, outcome: 'reproduced' },
      { index: 2, outcome: 'not_reproduced' },
    ]);
    expect(t.link.durable.map((d) => d.type).filter((x) => x.startsWith('job.'))).toEqual(['job.accepted', 'job.status', 'job.status']);
    expect((t.link.of('job.status') as { status: string }[]).at(-1)!.status).toBe('completed');
    expect(t.link.of('usage')).toHaveLength(3);
  });

  it('goes on past a screen that differs (transient UI) when the symptom is still seen', async () => {
    // The recorded after-shot of step 1 doesn't match (e.g. a toast was visible then), but the path still works.
    const path = plan();
    path[0]!.expected_phash = perceptualHash(dialog);
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    const a = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[])[0]!.attempt;
    expect(a).toMatchObject({ mode: 'replay', outcome: 'reproduced' });
    expect(a.note).toContain('screen after step 1 differs from the recording');
    expect(t.resets()).toBe(1);
  });

  it('falls back to AI-located steps from the break when the replay goes off the recording', async () => {
    // The recorded tap on the first task misses; the AI step (FakeHands.act) reaches the detail screen.
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(1) });
    const r = await t.runner.run();
    expect(r.detail).toBe('3/3 attempts reproduced');
    const [first, second] = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(first).toMatchObject({ mode: 'ai_steps', outcome: 'reproduced' });
    expect(first!.note).toContain('replay broke at step 1 (screen after step 1 differs');
    // Every attempt restarts the deterministic path: two fresh apps each (replay, then AI from the break).
    expect(t.resets()).toBe(6);
    expect(second).toMatchObject({ mode: 'ai_steps' });
    expect(t.made[2]!.acts).toEqual([]);
    expect(t.made[1]!.acts).toEqual(['open the first task', 'type the title', 'click Save']);
  });

  it('inconclusive (never not reproduced) when the AI steps break too and there is no brain', async () => {
    const broken = () => {
      const d = new FakeDriver(1);
      d.act = async (i) => {
        d.acts.push(i);
        return {
          status: 'failed',
          summary: null,
          error: 'element not found',
          ms: 1,
          mapped: { substeps: [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
        };
      };
      return d;
    };
    const t = setup({ answers: [], drivers: broken, repro: { attempts: 1 } });
    const r = await t.runner.run();
    expect(r.detail).toBe('0/1 attempts reproduced');
    expect((t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[])[0]!.attempt).toMatchObject({
      mode: 'ai_steps',
      outcome: 'inconclusive',
      reason: 'replay broke at step 1: AI step failed: element not found',
      failed_at_step: 0,
      note: 'AI step failed: element not found',
    });
    // One check after the (diverged) replay, none after the broken AI steps.
    expect(t.vision.prompts).toHaveLength(1);
  });

  it('uses the brain when replay and AI steps both break', async () => {
    const calls: string[] = [];
    const brain: BrainRepro = {
      async run(h, p) {
        calls.push(p.finding_id);
        (h as FakeDriver).current = dialog;
        return { ok: true, note: 'done' };
      },
    };
    const broken = () => {
      const d = new FakeDriver(1);
      d.act = async () => ({
        status: 'failed',
        summary: null,
        error: 'nope',
        ms: 1,
        mapped: { substeps: [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
      });
      return d;
    };
    const t = setup({ answers: 'auto', drivers: broken, brain, repro: { attempts: 2 } });
    await t.runner.run();
    expect(calls).toEqual(['fnd_test0001', 'fnd_test0001']);
    // Each attempt: replay, AI steps, brain (3 fresh apps); attempt 2 starts over with the deterministic path.
    expect(t.resets()).toBe(6);
    expect((t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[])[0]!.attempt).toMatchObject({
      mode: 'brain',
      outcome: 'reproduced',
    });
  });

  it('decides on the full screenshot by default, even with a crop hint', async () => {
    const t = setup({
      answers: ['yes', 'no'],
      drivers: () => new FakeDriver(),
      repro: { attempts: 1, crop_hint: { sha256: 'a'.repeat(64), rect: { left: 0, top: 0, width: 100, height: 60 } } },
    });
    await t.runner.run();
    const [a0] = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(a0!.vision_check!.image.crop_of).toBeUndefined();
    expect(a0!.vision_check!.before_image!.crop_of).toBeUndefined();
    expect(a0!.vision_check!.answer).toBe('yes');
    expect(t.vision.prompts).toHaveLength(2);
  });

  it('legacy: crops the symptom check to the hint and falls back to the full screen when the crop says no', async () => {
    const t = setup({
      decisionOnFull: false,
      answers: ['no', 'yes', 'no', 'yes', 'no'],
      drivers: () => new FakeDriver(),
      repro: { attempts: 2, crop_hint: { sha256: 'a'.repeat(64), rect: { left: 0, top: 0, width: 100, height: 60 } } },
    });
    await t.runner.run();
    const [a0, a1] = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(a0!.vision_check!.image.crop_of).toBeUndefined(); // the full screenshot answered yes
    expect(a0!.vision_check!.before_image!.crop_of).toBeUndefined(); // compared on the full screen too
    expect(a1!.vision_check!.image.crop_of?.rect).toEqual({ left: 0, top: 0, width: 100, height: 60 });
    // The before image is the same crop of the screen before the trigger.
    expect(a1!.vision_check!.before_image!.crop_of?.rect).toEqual({ left: 0, top: 0, width: 100, height: 60 });
    expect(a1!.vision_check!.answer).toBe('yes');
    expect(t.vision.prompts).toHaveLength(5);
  });

  it('a symptom already visible before the trigger does not reproduce', async () => {
    const t = setup({ answers: ['yes', 'yes'], drivers: () => new FakeDriver(), repro: { attempts: 1 } });
    await t.runner.run();
    const [a] = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(a!.vision_check).toMatchObject({ answer: 'unclear' });
    expect(a!.vision_check!.explanation).toMatch(/^Already visible before the trigger/);
    expect(a!.outcome).not.toBe('reproduced');
  });
});

type A = z.infer<typeof ReproAttempt>;
const attemptsOf = (link: FakeLink) => (link.of('repro.result') as { attempt: A }[]).map((x) => x.attempt);
const failedAct = (d: FakeHands) => async (i: string) => {
  d.acts.push(i);
  return {
    status: 'failed' as const,
    summary: null,
    error: 'element not found',
    ms: 1,
    mapped: { substeps: [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
  };
};

describe('repro runner: path execution rules', () => {
  it('locates every click by its content description, never at the recorded position; landings are kept as data', async () => {
    // Recorded elsewhere (x = 90, 95): the replay clicks where the descriptions are found now (x = 1, 3).
    const path = plan();
    path[0]!.actions![0]!.center = [90, 10];
    path[2]!.actions![0]!.center = [95, 10];
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    expect(t.made[0]!.performed).toEqual(['tap 1', 'type s3cret-pass', 'tap 3']);
    const [a] = attemptsOf(t.link);
    expect(a).toMatchObject({ mode: 'replay', outcome: 'reproduced' });
    expect(ReproAttempt.parse(a).located).toEqual([
      { step: 0, action_type: 'Tap', locate_prompt: 'thing 1', center: [1, 10], rect: { left: 0, top: 0, width: 3, height: 20 } },
      { step: 1, action_type: 'Input', locate_prompt: 'title', center: [5, 5], rect: { left: 4, top: 0, width: 3, height: 10 } },
      { step: 2, action_type: 'Tap', locate_prompt: 'thing 3', center: [3, 10], rect: { left: 2, top: 0, width: 3, height: 20 } },
    ]);
  });

  it('a click without a content description runs as an AI step from its instruction', async () => {
    const path = plan();
    path[0]!.actions![0]!.locate_prompt = null;
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    expect(t.made[0]!.acts).toEqual(['open the first task']);
    expect(t.made[0]!.performed).toEqual(['type s3cret-pass', 'tap 3']);
  });

  it('regression: a map step with no recorded actions runs as an AI step', async () => {
    const path = plan();
    path[0]!.actions = [];
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    expect(t.made[0]!.acts).toEqual(['open the first task']);
    expect(attemptsOf(t.link)[0]).toMatchObject({ mode: 'replay', outcome: 'reproduced' });
  });

  it('a description that is not on the screen breaks the replay (AI steps take over from there)', async () => {
    const t = setup({
      answers: 'auto',
      drivers: () => {
        const d = new FakeDriver();
        d.locations = d.locations.filter((l) => l.match !== 'thing 1');
        return d;
      },
      repro: { attempts: 1 },
    });
    await t.runner.run();
    const [a] = attemptsOf(t.link);
    expect(a).toMatchObject({ mode: 'ai_steps', outcome: 'reproduced' });
    expect(a!.note).toContain(`couldn't find "thing 1" on the screen`);
  });

  it('waits up to the grace period for a slow screen instead of calling it a divergence', async () => {
    const clock = { t: 0 };
    class Slow extends FakeDriver {
      private ready = Number.POSITIVE_INFINITY;
      override async perform(a: Parameters<ReplayDriver['perform']>[0], c: Parameters<ReplayDriver['perform']>[1]) {
        const from = this.current;
        await super.perform(a, c);
        // The detail screen renders 1.2 s after the tap.
        if (from === list && this.current === detail) {
          this.current = list;
          this.ready = clock.t + 1200;
        }
      }
      override async screenshot(): Promise<Buffer> {
        if (clock.t >= this.ready) {
          this.current = detail;
          this.ready = Number.POSITIVE_INFINITY;
        }
        return this.current;
      }
    }
    const t = setup({ answers: 'auto', drivers: () => new Slow(), repro: { attempts: 1 }, clock });
    await t.runner.run();
    const [a] = attemptsOf(t.link);
    expect(a).toMatchObject({ mode: 'replay', outcome: 'reproduced', note: null });
    expect(clock.t).toBeGreaterThanOrEqual(1200);
    expect(clock.t).toBeLessThan(3000);
  });

  it('a route that ends on the wrong screen is inconclusive, not "not reproduced"', async () => {
    const path = plan();
    // The trigger was recorded on the list screen, but the path ends on the detail screen.
    path[2]!.from_screen = { screen_id: null, name: 'Task list', phash: perceptualHash(list) };
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    const r = await t.runner.run();
    expect(r.detail).toBe('0/1 attempts reproduced');
    const [a] = attemptsOf(t.link);
    expect(a).toMatchObject({ mode: 'ai_steps', outcome: 'inconclusive', reason: WRONG_SCREEN, vision_check: null });
    expect(a!.note).toBe(`${WRONG_SCREEN} (expected Task list)`);
    // The trigger never ran and no symptom question was asked.
    expect(t.made.every((d) => !d.performed.includes('tap 3'))).toBe(true);
    expect(t.vision.prompts).toHaveLength(0);
  });

  it('the right screen before the trigger passes the check', async () => {
    const path = plan();
    path[2]!.from_screen = { screen_id: null, name: 'Task', phash: perceptualHash(detail) };
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]).toMatchObject({ mode: 'replay', outcome: 'reproduced' });
  });

  it('a broken preamble is "couldn\'t get past sign-in"', async () => {
    const path = plan().map((s, i) => (i === 0 ? { ...s, role: 'preamble' as const } : s));
    const t = setup({
      answers: [],
      drivers: () => {
        const d = new FakeDriver(1);
        d.act = failedAct(d);
        return d;
      },
      repro: { attempts: 1, path },
    });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]).toMatchObject({ outcome: 'inconclusive', reason: SIGN_IN_FAILED, failed_at_step: 0 });
  });

  it('regression: after a reset the brain-guided attempt signs in first', async () => {
    const seen: string[][] = [];
    const brain: BrainRepro = {
      async run(h) {
        seen.push([...(h as FakeDriver).performed]);
        (h as FakeDriver).current = dialog;
        return { ok: true, note: 'done' };
      },
    };
    const signIn: ReproStep = {
      instruction: 'sign in',
      transition_id: null,
      expected_screen_id: null,
      trigger: false,
      role: 'preamble',
      actions: [{ action_type: 'Input', center: [5, 5], text: '{{cred:demo-user}}', key: null, scroll: null, locate_prompt: 'title' }],
      expected_phash: null,
    };
    const t = setup({
      answers: 'auto',
      drivers: () => {
        const d = new FakeDriver(1);
        d.act = failedAct(d);
        return d;
      },
      brain,
      repro: { attempts: 2, setup: [signIn] },
    });
    await t.runner.run();
    // Both brain attempts start on a fresh, signed-in app; every attempt restarts with the deterministic path.
    expect(seen).toEqual([['type s3cret-pass'], ['type s3cret-pass']]);
    expect(attemptsOf(t.link).map((a) => [a.mode, a.outcome])).toEqual([
      ['brain', 'reproduced'],
      ['brain', 'reproduced'],
    ]);
    // Per attempt: replay (tap 1), AI steps from step 1 (the act fails), brain on a fresh app after the sign-in.
    expect(t.made.map((d) => d.performed[0] ?? d.acts[0])).toEqual([
      'tap 1',
      'open the first task',
      'type s3cret-pass',
      'tap 1',
      'open the first task',
      'type s3cret-pass',
    ]);
  });

  it('a sign-in that fails before the brain is inconclusive', async () => {
    const brain: BrainRepro = { run: async () => ({ ok: true, note: null }) };
    const signIn: ReproStep = {
      instruction: 'sign in',
      transition_id: null,
      expected_screen_id: null,
      trigger: false,
      actions: [{ action_type: 'Tap', center: [5, 5], text: null, key: null, scroll: null, locate_prompt: 'Sign in button' }],
      expected_phash: null,
    };
    const t = setup({
      answers: [],
      drivers: () => {
        const d = new FakeDriver(1);
        d.act = failedAct(d);
        return d;
      },
      brain,
      repro: { attempts: 1, setup: [signIn] },
    });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]).toMatchObject({ mode: 'brain', outcome: 'inconclusive', reason: SIGN_IN_FAILED });
  });
});

describe('repro runner: symptom kinds', () => {
  it('change: one question on before | after; an unchanged screen is the evidence', async () => {
    // The trigger (delete) changes nothing: before == after. That is the bug, not a missed click.
    const path = plan();
    path[2]!.actions = [{ ...tap(3), locate_prompt: 'thing 3' }];
    const sizes: { width: number; height: number }[] = [];
    const t = setup({
      answers: ['yes'],
      drivers: () => {
        const d = new FakeDriver();
        d.locations = d.locations.map((l) => (l.match === 'thing 3' ? { ...l, rect: { ...l.rect, left: 40 } } : l)); // tap 41: no-op
        return d;
      },
      repro: { attempts: 1, path, symptom_kind: 'change', symptom_check: 'Is the task count the same in both images?' },
    });
    const call = t.vision.call.bind(t.vision);
    t.vision.call = async (img, prompt, o) => {
      sizes.push(pngSize(img));
      return call(img, prompt, o);
    };
    await t.runner.run();
    const [a] = attemptsOf(t.link);
    expect(a).toMatchObject({ outcome: 'reproduced', vision_check: { kind: 'change', answer: 'yes' } });
    expect(a!.vision_check!.before_image!.sha256).toBe(imageRefFor(detail).sha256);
    expect(a!.vision_check!.image.sha256).toBe(imageRefFor(detail).sha256);
    // One call, on the side-by-side composite (no "already visible before" second question).
    expect(t.vision.prompts).toHaveLength(1);
    expect(t.vision.prompts[0]).toContain('Image 1 (LEFT) is the screen BEFORE');
    const one = pngSize(detail);
    expect(sizes).toEqual([{ width: one.width * 2 + 16, height: one.height }]);
  });

  it('change: the before image comes from the step marked capture_before', async () => {
    const path = plan();
    path[0]!.capture_before = true;
    const t = setup({ answers: ['yes'], drivers: () => new FakeDriver(), repro: { attempts: 1, path, symptom_kind: 'change' } });
    await t.runner.run();
    const [a] = attemptsOf(t.link);
    expect(a!.vision_check!.before_image!.sha256).toBe(imageRefFor(detail).sha256);
    expect(a!.vision_check!.image.sha256).toBe(imageRefFor(dialog).sha256);
  });

  it('change: a brain-guided attempt has no before image and is inconclusive', async () => {
    const brain: BrainRepro = {
      async run(h) {
        (h as FakeDriver).current = dialog;
        return { ok: true, note: null };
      },
    };
    const t = setup({
      answers: [],
      drivers: () => {
        const d = new FakeDriver(1);
        d.act = failedAct(d);
        return d;
      },
      brain,
      repro: { attempts: 1, symptom_kind: 'change' },
    });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]).toMatchObject({
      mode: 'brain',
      outcome: 'inconclusive',
      reason: 'no before image for the change symptom',
    });
  });
});

describe('suspect gate: symptom kinds', () => {
  const verification = { status: 'verified', checks: [], note: null } as never;
  it('regression: an unchanged count after a delete passes the gate as a change symptom', async () => {
    const v = vision(['yes']);
    const before = { png: detail, ref: imageRefFor(detail) };
    const g = await runSuspectGate({
      vision: v,
      png: detail,
      shot: imageRefFor(detail),
      question: 'Is the total task count the same in both images?',
      lastAct: { stepId: 'stp_test0001', verification, before },
      kind: 'change',
    });
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', kind: 'change', before_image: { sha256: before.ref.sha256 } });
    expect(v.prompts).toHaveLength(1);
  });

  it('static: a symptom already there before the act is still rejected', async () => {
    const v = vision(['yes', 'yes']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Does the dialog show an error?',
      lastAct: { stepId: 'stp_test0001', verification, before: { png: detail, ref: imageRefFor(detail) } },
    });
    expect(g.gate.symptom?.answer).toBe('unclear');
  });
});

describe('symptom question rules', () => {
  it('regression: the brain is told never to put session-only numbers or names into a symptom question', () => {
    const p = buildSystemPrompt(
      { system_prompt: 'You test.', act_granularity: 'coarse' },
      {
        project_name: 'p',
        mode: 'explore',
        mission_goal: null,
        handover_summary: null,
        known_screens: [],
        least_visited: [],
        flows_tested: [],
        open_findings: [],
        known_limits: [],
        vocabulary: [],
        credential_refs: [],
      } as never,
      null,
    );
    expect(p).toContain('Never put numbers, names or items that');
    expect(p).toContain('static = wrong in one screenshot');
    expect(p).toContain('change = the app');
  });
});

describe('repro helpers', () => {
  it('parses scroll instructions and crops around the acted-on element', () => {
    expect(parseScrollInstruction('scroll down to_end')).toEqual({ direction: 'down', amount: 'to_end' });
    expect(parseScrollInstruction('click scroll bar')).toBeNull();
    expect(symptomCrop({ left: 1200, top: 700, width: 40, height: 20 }, { width: 1280, height: 720 })).toEqual({
      left: 640,
      top: 360,
      width: 640,
      height: 360,
    });
  });
});

describe('brain repro link', () => {
  it('drops job frames and numbers sessions across brain attempts', () => {
    const link = new FakeLink();
    const counter = { next: 1 };
    const session = { id: 'ses_a0000001', index: 1 } as never;
    for (const l of [quietLink(link, counter), quietLink(link, counter)]) {
      l.sendDurable('job.status', { job_id: 'job_test0001', status: 'running', detail: null });
      l.sendDurable('session.started', { session });
    }
    expect(link.durable.map((d) => d.type)).toEqual(['session.started', 'session.started']);
    expect((link.of('session.started') as { session: { index: number } }[]).map((p) => p.session.index)).toEqual([1, 2]);
  });
});
