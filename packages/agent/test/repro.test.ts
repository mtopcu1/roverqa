// Repro jobs with a scripted fake driver (no browser, no model): deterministic replay, the AI-step fallback when
// the replay breaks, the brain fallback, and the symptom check per attempt.
import { type JobAssignment, ReproAttempt, type ReproStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { perceptualHash } from '../src/image/png.js';
import { symptomCrop } from '../src/repro/gate.js';
import { quietLink } from '../src/repro/index.js';
import { parseScrollInstruction, type ReplayDriver, substituteCredentials } from '../src/repro/replay.js';
import { type BrainRepro, ReproRunner } from '../src/repro/runner.js';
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
}) {
  const link = new FakeLink();
  const made: FakeDriver[] = [];
  let resets = 0;
  const v = vision(opts.answers);
  const assignment = reproAssignment(opts.repro);
  if (opts.decisionOnFull === false) assignment.vision.cost.symptom_decision_on_full = false;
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
  });
  return { runner, link, made, resets: () => resets, vision: v };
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
    // Attempt 1 needed two fresh apps (replay, then AI); later attempts start in AI mode at the break.
    expect(t.resets()).toBe(4);
    expect(second).toMatchObject({ mode: 'ai_steps' });
    expect(t.made[1]!.acts).toEqual(['open the first task', 'type the title', 'click Save']);
  });

  it('reports path_failed when the AI steps break too and there is no brain', async () => {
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
      outcome: 'path_failed',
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
    // Attempt 1: replay, AI steps, brain (3 fresh apps); attempt 2 goes straight to the brain.
    expect(t.resets()).toBe(4);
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
