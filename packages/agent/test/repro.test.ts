// Repro jobs with a scripted fake driver (no browser, no model): deterministic replay, the AI-step fallback when
// the replay breaks, the brain fallback, and the symptom check per attempt.
import { type JobAssignment, ReproAttempt, type ReproStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { buildSystemPrompt } from '../src/brain/prompt.js';
import { parseScrollInstruction, type ReplayDriver } from '../src/hands/recorded.js';
import { imageRefFor, perceptualHash, pngSize } from '../src/image/png.js';
import { type RecordedStep, runSuspectGate, symptomCrop, walkBackTrigger } from '../src/repro/gate.js';
import { quietLink } from '../src/repro/index.js';
import { type BrainRepro, ReproRunner, SIGN_IN_FAILED, TYPED_VALUE, WRONG_SCREEN } from '../src/repro/runner.js';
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
      actions: [{ action_type: 'Input', center: [5, 5], text: 'Buy milk', key: null, scroll: null, locate_prompt: 'title' }],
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
  async perform(a: Parameters<ReplayDriver['perform']>[0]): Promise<void> {
    this.performed.push(a.action_type === 'Input' ? `type ${a.text ?? ''}` : `tap ${a.center![0]}`);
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
  /** Replaces the scripted vision (raw replies). */
  vision?: VisionCaller & { prompts: string[] };
  /** vision_cost.symptom_decision_on_full (default true). */
  decisionOnFull?: boolean;
  clock?: { t: number };
}) {
  const link = new FakeLink();
  const made: FakeDriver[] = [];
  let resets = 0;
  const v = opts.vision ?? vision(opts.answers);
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
  it('never types a credential outside the sign-in preamble unless the screen is the sign-in form', async () => {
    // A recorded step that typed the password into a settings field (a sign-in hop replayed while signed in).
    const path = plan();
    path[1] = { ...path[1]!, role: 'step', instruction: 'Type {{cred:demo-user}} and press Enter' };
    path[1]!.actions = [{ ...path[1]!.actions![0]!, text: '{{cred:demo-user}}' }];
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    for (const d of t.made) {
      expect(d.performed.join(' ')).not.toContain('s3cret-pass');
      expect(d.acts.join(' ')).not.toContain('s3cret-pass');
    }
    expect(t.vision.prompts.some((p) => p.includes('sign-in'))).toBe(true);
    expect(attemptsOf(t.link)[0]!.reason).toMatch(/not the sign-in form/);
  });

  it('types a credential outside the preamble on the sign-in form', async () => {
    const path = plan();
    path[1] = { ...path[1]!, role: 'step' };
    path[1]!.actions = [{ ...path[1]!.actions![0]!, text: '{{cred:demo-user}}' }];
    // Login check yes, then the symptom yes on the trigger and no on the screen before it.
    const t = setup({ answers: ['yes', 'yes', 'no'], drivers: () => new FakeDriver(), repro: { attempts: 1, path } });
    await t.runner.run();
    expect(t.made[0]!.performed).toEqual(['tap 1', 'type s3cret-pass', 'tap 3']);
  });

  it('replays the recorded actions on a fresh app per attempt and checks the symptom each time', async () => {
    // One question per attempt on the final screen (a static symptom is never asked about the screen before).
    const t = setup({ answers: ['yes', 'yes', 'no'], drivers: () => new FakeDriver() });
    const r = await t.runner.run();
    expect(r).toMatchObject({ status: 'completed', detail: '2/3 attempts reproduced' });
    expect(t.resets()).toBe(3);
    expect(t.made).toHaveLength(3);
    expect(t.made.every((d) => d.closed)).toBe(true);
    // Exact inputs; no model-driven acts.
    expect(t.made[0]!.performed).toEqual(['tap 1', 'type Buy milk', 'tap 3']);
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
      answers: ['yes'],
      drivers: () => new FakeDriver(),
      repro: { attempts: 1, crop_hint: { sha256: 'a'.repeat(64), rect: { left: 0, top: 0, width: 100, height: 60 } } },
    });
    await t.runner.run();
    const [a0] = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(a0!.vision_check!.image.crop_of).toBeUndefined();
    expect(a0!.vision_check!.before_image!.crop_of).toBeUndefined();
    expect(a0!.vision_check!.answer).toBe('yes');
    expect(t.vision.prompts).toHaveLength(1);
  });

  it('legacy: crops the symptom check to the hint and falls back to the full screen when the crop says no', async () => {
    const t = setup({
      decisionOnFull: false,
      answers: ['no', 'yes', 'yes'],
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
    expect(t.vision.prompts).toHaveLength(3);
  });

  it('static: a symptom already visible before the trigger still reproduces (regression: replays were thrown away)', async () => {
    // Every screen shows the symptom, also the one before the trigger. Before the fix the replay asked about the
    // before screen too and turned each "yes" into "unclear", so only the brain-guided fallback could confirm it.
    const t = setup({ answers: 'auto', drivers: () => new FakeDriver(), repro: { attempts: 3 } });
    const r = await t.runner.run();
    const as = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(as.map((a) => [a.mode, a.outcome])).toEqual([
      ['replay', 'reproduced'],
      ['replay', 'reproduced'],
      ['replay', 'reproduced'],
    ]);
    expect(r.detail).toBe('3/3 attempts reproduced');
    // One question per attempt, none about the before screen; the before screen is still attached as evidence.
    expect(t.vision.prompts).toHaveLength(3);
    expect(as[0]!.vision_check!.before_image).toBeDefined();
    expect(as[0]!.vision_check!.explanation).not.toMatch(/Already visible/);
  });
});

/** A driver whose date field doesn't take the typed value (it reads back something else). */
class WrongDateDriver extends FakeDriver {
  private noted: string[] = [];
  noteTypedMismatch(m: string) {
    this.noted.push(m);
  }
  takeTypedMismatches() {
    return this.noted.splice(0);
  }
  override async perform(a: Parameters<ReplayDriver['perform']>[0]) {
    await super.perform(a);
    if (a.action_type === 'Input') this.noteTypedMismatch('a date input reads "122026-02-05" after typing, expected "2026-12-25"');
  }
}

describe('typed values', () => {
  it('a typed value that did not stick makes a "not seen" attempt inconclusive, never not reproduced', async () => {
    const t = setup({ answers: ['no', 'yes'], drivers: () => new WrongDateDriver(), repro: { attempts: 2 } });
    const r = await t.runner.run();
    const as = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(as[0]).toMatchObject({
      outcome: 'inconclusive',
      reason: `${TYPED_VALUE}: a date input reads "122026-02-05" after typing, expected "2026-12-25"`,
    });
    // A symptom that showed anyway still counts.
    expect(as[1]).toMatchObject({ outcome: 'reproduced' });
    expect(r.detail).toBe('1/2 attempts reproduced');
  });

  it('without a mismatch, "not seen" stays not reproduced', async () => {
    const t = setup({ answers: ['no'], drivers: () => new FakeDriver(), repro: { attempts: 1 } });
    await t.runner.run();
    const [a] = (t.link.of('repro.result') as { attempt: z.infer<typeof ReproAttempt> }[]).map((x) => x.attempt);
    expect(a).toMatchObject({ outcome: 'not_reproduced' });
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
    expect(t.made[0]!.performed).toEqual(['tap 1', 'type Buy milk', 'tap 3']);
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
    expect(t.made[0]!.performed).toEqual(['type Buy milk', 'tap 3']);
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
      override async perform(a: Parameters<ReplayDriver['perform']>[0]) {
        const from = this.current;
        await super.perform(a);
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

  it('change: a replay with no screen before the trigger is inconclusive, not judged on the after screen alone', async () => {
    class NoShotBeforeTrigger extends FakeDriver {
      private shotsAfterTyping = 0;
      override async screenshot(): Promise<Buffer> {
        // After the second action: the first screenshot ends that step's grace wait, the second is the trigger's before.
        if (this.performed.length === 2 && ++this.shotsAfterTyping === 2) throw new Error('screenshot failed');
        return super.screenshot();
      }
    }
    const t = setup({
      answers: ['yes'],
      drivers: () => new NoShotBeforeTrigger(),
      repro: { attempts: 1, path: plan(), symptom_kind: 'change' },
    });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]).toMatchObject({
      outcome: 'inconclusive',
      reason: 'no before image for the change symptom',
      vision_check: null,
    });
    expect(t.vision.prompts).toHaveLength(0);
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

  // No screen before the trigger to compare with: the gate asks the plain question on the current screen (the repro
  // later refuses to judge a change without a before image). It must not try a before/after comparison with nothing.
  it.each([
    ['no act yet', null],
    ['an act without a before screen', { stepId: 'stp_test0001', verification, before: null }],
  ])('a change symptom with %s is checked on the current screen alone', async (_, lastAct) => {
    const v = vision(['yes']);
    const g = await runSuspectGate({
      vision: v,
      png: detail,
      shot: imageRefFor(detail),
      question: 'Is the total task count the same as before?',
      lastAct,
      kind: 'change',
    });
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', image: { sha256: imageRefFor(detail).sha256 } });
    expect(g.gate.symptom?.kind).toBeUndefined();
    expect(g.gate.symptom?.before_image).toBeUndefined();
    expect(g.gate.act).toEqual(lastAct ? { step_id: 'stp_test0001', verification } : null);
    expect(v.prompts).toHaveLength(1);
    expect(v.prompts[0]).not.toContain('Image 1 (LEFT) is the screen BEFORE');
  });

  // The legacy crop-first order (decision not on the full screen): each crop asked counts, and each crop that did not
  // answer "yes" counts as a fallback to the full screen. The counts of the first-try frame and the current one add up.
  it('legacy crop-first: counts the crops asked and the fallbacks to the full screen', async () => {
    const targetRect = { left: 0, top: 0, width: 10, height: 10 };
    const yes = await runSuspectGate({
      vision: vision(['yes']),
      png: detail,
      shot: imageRefFor(detail),
      question: 'Does the dialog show an error?',
      lastAct: { stepId: 'stp_test0001', verification, before: null, targetRect },
      decisionOnFull: false,
    });
    expect(yes.symptom).toMatchObject({ crops: 1, cropFallbacks: 0 });
    expect(yes.symptom.calls).toHaveLength(1);
    expect(yes.gate.symptom).toMatchObject({
      answer: 'yes',
      explanation: 'said yes',
      image: { crop_of: { sha256: imageRefFor(detail).sha256 } },
    });

    // First try: crop no, full no. Current screen: crop no, full yes, then the same question on the screen before
    // (it differs from the current one): no, so the current "yes" stands.
    const v = vision(['no', 'no', 'no', 'yes', 'no']);
    const g = await runSuspectGate({
      vision: v,
      png: detail,
      shot: imageRefFor(detail),
      question: 'Does the dialog show an error?',
      lastAct: { stepId: 'stp_test0001', verification, before: shot(list), firstTry: shot(list), targetRect },
      decisionOnFull: false,
    });
    expect(g.symptom).toMatchObject({ crops: 2, cropFallbacks: 2 });
    expect(g.symptom.calls).toHaveLength(5);
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', image: { sha256: imageRefFor(detail).sha256 } });
  });

  // The relational question, as the brain asked it in the acceptance run.
  const pagination = "Is the upper number in 'Showing X–Y of Z' larger than Z?";
  const shot = (png: Buffer) => ({ png, ref: imageRefFor(png) });
  const step = (id: string, instruction: string, before: Buffer, after: Buffer, screenId = 'scr_list', act = true): RecordedStep => ({
    stepId: id,
    verification: act ? verification : null,
    instruction,
    before: shot(before),
    after: shot(after),
    screenId,
  });
  // list = the list unfiltered (no bug); detail = filtered by Done ("Showing 1–9 of 8"); dialog = detail scrolled down.
  const { listNoise } = SCREENS;

  it('static: "already visible before the trigger" is never a rejection; with no history the last act stays the trigger', async () => {
    const v = vision(['yes', 'yes']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Does the dialog show an error?',
      lastAct: { stepId: 'stp_test0001', verification, before: shot(detail) },
    });
    expect(g.gate.symptom?.answer).toBe('yes');
    expect(g.gate.act?.step_id).toBe('stp_test0001');
  });

  it('regression: select Done ×2, scroll, report → the trigger walks back to the first select', async () => {
    const history = [
      step('stp_sign0001', 'sign in', listNoise, listNoise, 'scr_login'),
      step('stp_open0001', 'open the task list', listNoise, list),
      step('stp_done0001', 'select Done in the Any status dropdown', list, detail),
      step('stp_done0002', 'select Done in the Any status dropdown', detail, detail),
      step('stp_scrl0001', 'scroll down page', detail, dialog, 'scr_list', false),
    ];
    // Answers in order: the reported screen (yes), the screen before the last act (yes → already visible), then the
    // walk-back on after frames, newest first: scroll (yes), 2nd select (yes), 1st select (yes), open the list (no:
    // the walk stops there; the sign-in on another screen is never asked).
    const v = vision(['yes', 'yes', 'yes', 'yes', 'yes', 'no']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: pagination,
      lastAct: { stepId: 'stp_done0002', verification, before: shot(detail) },
      history,
      screenId: 'scr_list',
      decisionOnFull: true,
    });
    expect(g.triggerStepId).toBe('stp_done0001');
    expect(g.gate.act?.step_id).toBe('stp_done0001');
    expect(g.gate.symptom).toMatchObject({
      answer: 'yes',
      image: { sha256: imageRefFor(detail).sha256 },
      before_image: { sha256: imageRefFor(list).sha256 },
    });
    expect(g.gate.symptom?.explanation).toMatch(/earlier step "select Done/);
    expect(v.prompts).toHaveLength(6);
  });

  it('walk-back stops at the first frame where the symptom is absent', async () => {
    const history = [
      step('stp_a0000001', 'open the list', listNoise, list),
      step('stp_a0000002', 'select Done', list, detail),
      step('stp_a0000003', 'select Done', detail, detail),
    ];
    const v = vision(['yes', 'yes', 'no']);
    const w = await walkBackTrigger(v, pagination, history, 'scr_list');
    expect(w.step?.stepId).toBe('stp_a0000002');
    expect(w.onArrival).toBe(false);
    expect(v.prompts).toHaveLength(3);
  });

  it('regression: a bug visible on arrival → the trigger is the navigation that reached the screen', async () => {
    const history = [
      step('stp_sign0001', 'sign in', listNoise, list, 'scr_login'),
      step('stp_nav00001', 'open the board', list, detail, 'scr_board'),
      step('stp_scrl0001', 'scroll down page', detail, dialog, 'scr_board', false),
    ];
    const v = vision(['yes', 'yes']);
    const w = await walkBackTrigger(v, 'Is a column of the board cut off?', history, 'scr_board');
    expect(w.step?.stepId).toBe('stp_nav00001');
    expect(w.onArrival).toBe(true);
    // Capped to the same screen: the sign-in frame is never asked.
    expect(v.prompts).toHaveLength(2);
  });

  it('regression: a bug that appears only after a scroll → the trigger is the scroll', async () => {
    const history = [
      step('stp_done0001', 'select Done in the Any status dropdown', list, detail),
      step('stp_scrl0001', 'scroll down page', detail, dialog, 'scr_list', false),
      step('stp_scrl0002', 'scroll down page', dialog, dialog, 'scr_list', false),
    ];
    // The report came after a second scroll, so the walk-back runs: 2nd scroll (yes), 1st scroll (yes), select (no).
    const v = vision(['yes', 'yes', 'yes', 'yes', 'no']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Does the footer overlap the last row?',
      lastAct: { stepId: 'stp_done0001', verification, before: shot(list) },
      history,
      screenId: 'scr_list',
      decisionOnFull: true,
    });
    expect(g.triggerStepId).toBe('stp_scrl0001');
    // A scroll has no act verification: the gate's act is null (control accepts that).
    expect(g.gate.act).toBeNull();
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', before_image: { sha256: imageRefFor(detail).sha256 } });
  });

  it('regression: a symptom the agent confirmed with one more step (a reload) moves the trigger to the step before', async () => {
    // Post a comment (the count stays), reload (now it shows), report: the last act no longer shows the symptom.
    const history = [step('stp_post0001', 'post a comment', list, detail), step('stp_rld00001', 'reload the page', detail, dialog)];
    const v = vision(['no', 'yes']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Is the comment count still unchanged right after posting a comment?',
      kind: 'change',
      lastAct: { stepId: 'stp_rld00001', verification, before: shot(detail) },
      history,
      screenId: 'scr_list',
    });
    expect(g.triggerStepId).toBe('stp_post0001');
    expect(g.gate.symptom).toMatchObject({
      answer: 'yes',
      image: { sha256: imageRefFor(detail).sha256 },
      before_image: { sha256: imageRefFor(list).sha256 },
    });
    expect(g.gate.symptom?.explanation).toMatch(/gone by the report/);
    expect(v.prompts).toHaveLength(2);
  });

  it('a static symptom absent now and on the step before stays rejected, one extra question only', async () => {
    const history = [
      step('stp_open0001', 'open the list', listNoise, list),
      step('stp_post0001', 'post a comment', list, detail),
      step('stp_rld00001', 'reload the page', detail, dialog),
    ];
    const v = vision(['no', 'no']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Does the list show the deleted task?',
      lastAct: { stepId: 'stp_rld00001', verification, before: shot(detail) },
      history,
      screenId: 'scr_list',
      decisionOnFull: true,
    });
    expect(g.triggerStepId).toBeUndefined();
    expect(g.gate.symptom?.answer).toBe('no');
    expect(g.gate.act?.step_id).toBe('stp_rld00001');
    expect(v.prompts).toHaveLength(2);
  });

  it('regression: a change symptom on a screen the last act came back to compares that screen as last seen (open, delete, back on the list)', async () => {
    const history = [
      step('stp_open0001', 'open the task list', listNoise, list),
      step('stp_task0001', 'open a task', list, detail, 'scr_detail'),
      step('stp_del00001', 'delete the task', detail, dialog),
    ];
    // Same view state? (yes), then the change question.
    const v = vision(['yes', 'yes']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Is the total task count the same in both images?',
      lastAct: { stepId: 'stp_del00001', verification, before: shot(detail) },
      history,
      screenId: 'scr_list',
      kind: 'change',
    });
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', kind: 'change', before_image: { sha256: imageRefFor(list).sha256 } });
    expect(v.prompts).toHaveLength(2);
  });

  it('regression: a change symptom is compared with its screen in the same view state, not the newest frame of it (filtered list vs whole list)', async () => {
    const history = [
      step('stp_open0001', 'open the task list', listNoise, list),
      step('stp_filt0001', 'select a project in the project filter', list, listNoise),
      step('stp_new00001', 'create a task', listNoise, detail, 'scr_detail'),
      step('stp_del00001', 'delete the task', detail, dialog),
    ];
    // The filtered list is another view state (no), the whole list is the same (yes), then the change question.
    const v = vision(['no', 'yes', 'yes']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Is the total task count the same in both images?',
      lastAct: { stepId: 'stp_del00001', verification, before: shot(detail) },
      history,
      screenId: 'scr_list',
      kind: 'change',
    });
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', before_image: { sha256: imageRefFor(list).sha256 } });
    expect(g.symptom.calls).toHaveLength(3);
  });

  it("regression: a change symptom whose act opened a view the session saw before keeps the act's own before frame (no earlier frame equal to the report)", async () => {
    const history = [
      step('stp_next0001', 'click Next', list, dialog, 'scr_dialog'),
      step('stp_esc00001', 'press Escape', dialog, list),
      step('stp_next0002', 'click Next', list, dialog, 'scr_dialog'),
    ];
    const v = vision(['yes']);
    const g = await runSuspectGate({
      vision: v,
      png: dialog,
      shot: imageRefFor(dialog),
      question: 'Did clicking Next open a dialog instead of the next page?',
      lastAct: { stepId: 'stp_next0002', verification, before: shot(list) },
      history,
      screenId: 'scr_dialog',
      kind: 'change',
    });
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', before_image: { sha256: imageRefFor(list).sha256 } });
    expect(v.prompts).toHaveLength(1);
  });

  it('change symptoms keep the before/after rule: no walk-back', async () => {
    const v = vision(['yes']);
    const g = await runSuspectGate({
      vision: v,
      png: detail,
      shot: imageRefFor(detail),
      question: 'Is the total task count the same in both images?',
      lastAct: { stepId: 'stp_test0001', verification, before: shot(detail) },
      history: [step('stp_test0001', 'delete the task', list, detail)],
      screenId: 'scr_list',
      kind: 'change',
    });
    expect(g.triggerStepId).toBeUndefined();
    expect(v.prompts).toHaveLength(1);
  });

  // A "needs two clicks" act: the frame after the first try still equals the before frame; the current screen is
  // after the second click, where the change finally showed.
  const secondClick = (v: ReturnType<typeof vision>) =>
    runSuspectGate({
      vision: v,
      png: detail,
      shot: imageRefFor(detail),
      question: 'After one click on Done, does the task still not show status Done?',
      lastAct: { stepId: 'stp_test0001', verification, before: shot(list), firstTry: shot(list) },
      kind: 'change',
    });

  it('regression: a change symptom after a second click is judged on the first-try frame', async () => {
    const v = vision(['yes']);
    const g = await secondClick(v);
    expect(g.gate.symptom).toMatchObject({
      answer: 'yes',
      kind: 'change',
      image: { sha256: imageRefFor(list).sha256 },
      before_image: { sha256: imageRefFor(list).sha256 },
    });
    expect(v.prompts).toHaveLength(1);
  });

  it('a change symptom not shown on the first-try frame falls back to the current screen', async () => {
    const v = vision(['no', 'yes']);
    const g = await secondClick(v);
    expect(g.gate.symptom).toMatchObject({ answer: 'yes', kind: 'change', image: { sha256: imageRefFor(detail).sha256 } });
    expect(g.symptom.calls).toHaveLength(2);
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
    // A large element: twice its width and three times its height, centred on it.
    expect(symptomCrop({ left: 900, top: 500, width: 400, height: 150 }, { width: 1920, height: 1080 })).toEqual({
      left: 700,
      top: 350,
      width: 800,
      height: 450,
    });
    // Near the top left corner: the minimum size, clamped to the image.
    expect(symptomCrop({ left: 10, top: 10, width: 20, height: 20 }, { width: 1920, height: 1080 })).toEqual({
      left: 0,
      top: 0,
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

/** Vision that answers every call with this raw reply text. */
function rawVision(text: string): VisionCaller & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    endpoint: assignment('http://127.0.0.1:9/v1').vision.insight,
    async call(_img, prompt) {
      prompts.push(prompt);
      return { text, reasoning: null, usage: { input: 900, output: 10 }, ms: 3, model: 'm' };
    },
  };
}

describe('repro verdicts: only a clear "no" is not reproduced', () => {
  const replies: [string, string][] = [
    ['empty reply', ''],
    ['garbled text', 'garbled !!'],
    ['answer "unclear"', '{"answer":"unclear","explanation":"the dialog is half hidden"}'],
    ['an answer that is neither yes nor no', '{"answer":"maybe","explanation":"hard to tell"}'],
    ['truncated JSON', '{"explanation": "The dialog shows'],
  ];
  for (const [name, text] of replies) {
    it(`${name} → inconclusive with the reason, never not reproduced`, async () => {
      const t = setup({ answers: [], vision: rawVision(text), drivers: () => new FakeDriver(), repro: { attempts: 1 } });
      const r = await t.runner.run();
      expect(r.detail).toBe('0/1 attempts reproduced');
      const [a] = attemptsOf(t.link);
      expect(a!.outcome).toBe('inconclusive');
      expect(a!.reason).toMatch(/^vision answer unclear/);
    });
  }

  it('"Yes." with punctuation and case is yes; two objects in one reply read the first', async () => {
    const yes = setup({ answers: [], vision: rawVision('{"answer": "Yes."}'), drivers: () => new FakeDriver(), repro: { attempts: 1 } });
    await yes.runner.run();
    expect(attemptsOf(yes.link)[0]!.outcome).toBe('reproduced');
    const two = setup({
      answers: [],
      vision: rawVision('{"explanation":"an error is shown","answer":"yes"} and {"answer":"no"}'),
      drivers: () => new FakeDriver(),
      repro: { attempts: 1 },
    });
    await two.runner.run();
    expect(attemptsOf(two.link)[0]!.outcome).toBe('reproduced');
  });

  it('a clear "no" stays not reproduced', async () => {
    const t = setup({
      answers: [],
      vision: rawVision('{"answer":" NO ","explanation":"no error"}'),
      drivers: () => new FakeDriver(),
      repro: { attempts: 1 },
    });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]!.outcome).toBe('not_reproduced');
  });

  it('a brain-guided attempt with an unclear answer is inconclusive', async () => {
    const brain: BrainRepro = {
      async run(h) {
        (h as FakeDriver).current = dialog;
        return { ok: true, note: 'completed: there' };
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
    const t = setup({ answers: [], vision: rawVision('{"answer":"unclear"}'), drivers: broken, brain, repro: { attempts: 1 } });
    await t.runner.run();
    expect(attemptsOf(t.link)[0]).toMatchObject({ mode: 'brain', outcome: 'inconclusive' });
  });
});
