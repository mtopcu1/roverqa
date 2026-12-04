// A replay of a plan of engine contract 2 (verify/plan.ts): one input per step on a fresh app, the measurements the
// plan asks for, and an attempt end as the stream's last record. The agent says where the replay stopped and what it
// measured; it never says whether the replay showed a defect.
// Each case names the general class of behaviour it covers. A scripted app, a fake link and a scripted vision caller
// stand in for the browser, control and the model.
import {
  type AttemptEnd,
  checkStreams,
  InfraError,
  type Input,
  type JobAssignment,
  type Measurement,
  type ReplayAction,
  StreamRecord,
  VerifyPlanV2,
} from '@roverqa/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { solidPng } from '../src/image/png.js';
import { markOwnAppUsed } from '../src/verify/fresh.js';
import { isVerifyJob, runVerifyJob } from '../src/verify/index.js';
import { PlanReplay, type PlanReplayDeps } from '../src/verify/plan.js';
import type { VisionCaller } from '../src/vision/client.js';
import { InfraFailure } from '../src/vision/infra.js';
import { VisionOutageGuard } from '../src/vision/outage.js';
import { assignment, FakeHands, FakeLink, SCREENS } from './helpers/fixtures.js';

beforeEach(() => markOwnAppUsed(false));

const RECT = { left: 130, top: 40, width: 20, height: 20 };
const APP_INSTANCE = 'inst_sample_1';

const outage = () =>
  new InfraFailure(
    InfraError.parse({
      service: 'vision',
      kind: 'server',
      http_status: 503,
      provider_message: 'the model is loading',
      endpoint: null,
      retry_at: null,
      at: '2026-12-01T10:00:00.000Z',
    }),
  );

type Reply = { answer: string; explanation: string } | Error;

/** A vision caller that answers from a list, in order; an Error in the list is thrown. */
function scripted(replies: Reply[] = []): VisionCaller & { calls: number } {
  const v = {
    calls: 0,
    endpoint: { id: null, name: 'test' } as unknown as VisionCaller['endpoint'],
    async call() {
      v.calls++;
      const next = replies.shift() ?? { answer: 'yes', explanation: 'It is shown.' };
      if (next instanceof Error) throw next;
      return { text: JSON.stringify(next), reasoning: null, usage: { input: 800, output: 9 }, ms: 7, model: 'm' };
    },
  };
  return v;
}

/** A scripted app: Menu shows the list, Edit the dialog, Close the list again. Everything else changes nothing. */
class App extends FakeHands {
  override readonly viewport = { width: 1280, height: 720 };
  readonly performed: ReplayAction[] = [];
  /** A locate of a description that contains this throws: the vision service is out. */
  outAt: string | null = null;
  constructor(known = ['Menu', 'Edit', 'Close', 'Name field']) {
    super(SCREENS.detail, []);
    this.locations = known.map((match) => ({ match, rect: RECT }));
  }
  override async locate(prompt: string) {
    if (this.outAt && prompt.includes(this.outAt)) throw outage();
    const at = await super.locate(prompt);
    // The app's own state: which of its targets is under the point the hands were given.
    if (at) this.under = prompt;
    return at;
  }
  private under: string | null = null;
  async perform(a: ReplayAction): Promise<void> {
    this.performed.push(a);
    if (a.action_type !== 'Tap' || !this.under) return;
    if (this.under.includes('Menu') || this.under.includes('Close')) this.current = SCREENS.list;
    if (this.under.includes('Edit')) this.current = SCREENS.dialog;
  }
  override async act(): Promise<never> {
    throw new Error('a replay of a plan plans nothing: no model act');
  }
}

const app = (known?: string[]) => new App(known);

const press = (said: string) => ({ kind: 'press' as const, target: { said } });

function plan(
  steps: VerifyPlanV2['steps'] = [press('Menu button'), press('Edit button')],
  wanted: VerifyPlanV2['measurements_wanted'] = [],
) {
  return VerifyPlanV2.parse({
    plan_id: 'pln_test0001',
    lead_id: 'led_test0001',
    strategy: 'full_path',
    steps,
    measurements_wanted: wanted,
  });
}

function job(p: VerifyPlanV2): JobAssignment & { plan: VerifyPlanV2 } {
  const a = assignment('http://127.0.0.1:9/v1');
  return {
    ...a,
    job: { ...a.job, kind: 'repro' as const, run_id: null, mode: null },
    app: { instance_id: APP_INSTANCE, url: null, reset: { url: null, command: 'true' } },
    repro: null,
    plan: p,
  };
}

function replay(p: VerifyPlanV2, o: Partial<PlanReplayDeps> & { app?: App; replies?: Reply[] } = {}) {
  const link = new FakeLink();
  const hands = o.app ?? app();
  const vision = scripted(o.replies);
  let t = 0;
  const run = new PlanReplay({
    assignment: job(p),
    link,
    vision,
    makeHands: async () => hands,
    resetApp: async () => {},
    ownApp: false,
    appInstance: APP_INSTANCE,
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    ...o,
  });
  return { run, link, hands, vision };
}

const records = (link: FakeLink): StreamRecord[] =>
  (link.of('stream.record') as { record: unknown }[]).map((x) => StreamRecord.parse(x.record));
const inputsOf = (rs: StreamRecord[]): Input[] => rs.flatMap((r) => (r.type === 'input' ? [r.input] : []));
function endOf(rs: StreamRecord[]): AttemptEnd {
  const last = rs.at(-1);
  if (last?.type !== 'attempt_end') throw new Error(`the last record is ${last?.type ?? 'missing'}, not an attempt end`);
  return last.attempt_end;
}
const only = (m: Measurement[]): Measurement => {
  expect(m).toHaveLength(1);
  return m[0] as Measurement;
};

describe("an attempt that cannot locate a step's target", () => {
  it('ends as stopped at that step with a reason, and says nothing about the bug', async () => {
    const { run, link, hands } = replay(plan([press('Menu button'), press('Archive button'), press('Edit button')]));
    const r = await run.run();
    const rs = records(link);
    const end = endOf(rs);
    expect(end.ended).toMatchObject({ type: 'stopped_at', step: 1, reason: 'diverged' });
    expect(end.steps.map((s) => [s.step, s.input_ids.length])).toEqual([
      [0, 1],
      [1, 0],
    ]);
    expect(end.steps[0]!.located).toMatchObject({ known: true, value: true });
    expect(end.steps[1]!.located).toMatchObject({ known: true, value: false });
    // The step after the one that stopped was not tried: one device action reached the app.
    expect(hands.performed).toHaveLength(1);
    expect(inputsOf(rs)).toHaveLength(1);
    // No outcome anywhere: not on the attempt end, not as a frame of the old path, not in the job's own words.
    expect(end).not.toHaveProperty('outcome');
    expect(link.of('verify.attempt')).toEqual([]);
    expect(link.of('finding.suspect')).toEqual([]);
    expect(JSON.stringify([rs, r, link.of('job.status')])).not.toMatch(/reproduc|confirmed|symptom/i);
    // The job did its work: it replayed as far as the plan could be followed, and said so.
    expect(r.status).toBe('completed');
  });
});

describe('a vision outage during a replay', () => {
  it("is unknown because of that service on the step, never 'not found'", async () => {
    const hands = app();
    hands.outAt = 'Edit';
    const { run, link } = replay(plan(), { app: hands });
    const r = await run.run();
    const end = endOf(records(link));
    expect(end.steps[1]!.located).toMatchObject({ known: false, reason: 'infra', infra: { service: 'vision', kind: 'outage' } });
    expect(end.ended).toMatchObject({ type: 'stopped_at', step: 1, reason: 'infra', infra: { service: 'vision', kind: 'outage' } });
    expect(r).toMatchObject({ status: 'blocked', infra: { service: 'vision', kind: 'server' } });
  });

  it('on a measurement leaves that measurement unknown, and the replay goes on', async () => {
    const { run, link } = replay(plan(undefined, [{ instrument: 'vision_question', question: 'Is the list shown?', at_step: 0 }]), {
      replies: [outage()],
    });
    await run.run();
    const end = endOf(records(link));
    expect(end.ended).toEqual({ type: 'completed' });
    expect(only(end.measurements).answer).toMatchObject({ known: false, reason: 'infra', infra: { service: 'vision', kind: 'outage' } });
  });
});

describe('a replay that follows the plan to its end', () => {
  it('leaves one input per step on one stream without holes, and the attempt end is the last record', async () => {
    const { run, link, hands } = replay(
      plan([press('Menu button'), press('Edit button'), { kind: 'key', target: {}, value: { key: 'Escape', masked: false } }]),
    );
    const r = await run.run();
    const rs = records(link);
    const inputs = inputsOf(rs);
    const end = endOf(rs);
    expect(r.status).toBe('completed');
    expect(end.ended).toEqual({ type: 'completed' });
    expect(end).toMatchObject({ plan_id: 'pln_test0001', stream: inputs[0]!.stream });
    expect(inputs.map((i) => i.kind)).toEqual(['press', 'press', 'key']);
    expect(end.steps.map((s) => s.input_ids)).toEqual(inputs.map((i) => [i.id]));
    expect(hands.performed.map((a) => a.action_type)).toEqual(['Tap', 'Tap', 'KeyboardPress']);
    expect(checkStreams(rs).problems).toEqual([]);
    expect(rs.filter((x) => x.type === 'gap' || x.type === 'rejected')).toEqual([]);
    expect(rs.filter((x) => x.type === 'attempt_end')).toHaveLength(1);
    expect(new Set(inputs.map((i) => i.environment.app_instance))).toEqual(new Set([APP_INSTANCE]));
    for (const i of inputs) {
      expect(link.blobs.has(i.frames.before)).toBe(true);
      expect(link.blobs.has(i.frames.after)).toBe(true);
    }
    // A press that changed the screen has a reaction; a key that changed nothing has none within the watch.
    expect(inputs[0]!.reaction.first.type).not.toBe('none_within');
    expect(inputs[2]!.reaction.first.type).toBe('none_within');
    // A step without a described target has nothing to locate.
    expect(end.steps[2]!.located).toMatchObject({ known: false, reason: 'not_applicable' });
    expect(link.of('job.status').at(-1)).toMatchObject({ status: 'completed' });
  });

  it('a target is found by what the plan called it, never at a point the plan carries', async () => {
    const { run, link, hands } = replay(plan([{ kind: 'press', target: { said: 'Menu button', point: { x: 1, y: 1 } } }]));
    await run.run();
    expect(hands.performed[0]!.center).toEqual([RECT.left + 10, RECT.top + 10]);
    expect(inputsOf(records(link))[0]!.target).toMatchObject({ said: 'Menu button', point: { x: RECT.left + 10, y: RECT.top + 10 } });
  });

  it('a typed credential travels as its reference, masked', async () => {
    const { run, link, hands } = replay(
      plan([{ kind: 'type', target: { said: 'Name field' }, value: { text: '{{cred:demo-user}}', masked: true } }]),
    );
    await run.run();
    const rs = records(link);
    expect(hands.performed[0]!.text).toBe('s3cret-pass');
    expect(JSON.stringify(link.durable)).not.toContain('s3cret-pass');
    expect(inputsOf(rs)[0]!.value).toMatchObject({ text: '{{cred:demo-user}}', masked: true });
  });

  it('a credential is typed only into the sign-in form: on another screen the attempt stops there', async () => {
    const { run, link, hands } = replay(
      plan([{ kind: 'type', target: { said: 'Name field' }, value: { text: '{{cred:demo-user}}', masked: true } }]),
      { replies: [{ answer: 'no', explanation: 'A settings form.' }] },
    );
    await run.run();
    const end = endOf(records(link));
    expect(hands.performed).toEqual([]);
    expect(end.ended).toMatchObject({ type: 'stopped_at', step: 0, reason: 'diverged' });
    expect(only(end.measurements)).toMatchObject({ instrument: 'vision_question', answer: { known: true, value: 'no' } });
  });
});

describe('the measurements a plan asks for', () => {
  it('a vision question is asked of the frame after its step: a yes, a no and an unclear answer are all measurements', async () => {
    const wanted = [
      { instrument: 'vision_question' as const, question: 'Is the list shown?', at_step: 0 },
      { instrument: 'vision_question' as const, question: 'Is a dialog open?', at_step: 1 },
      { instrument: 'vision_question' as const, question: 'Is the title cut off?', at_step: 1 },
    ];
    const { run, link, vision } = replay(plan(undefined, wanted), {
      replies: [
        { answer: 'yes', explanation: 'A list.' },
        { answer: 'no', explanation: 'No dialog.' },
        { answer: 'unclear', explanation: 'The title is partly covered.' },
      ],
    });
    await run.run();
    const rs = records(link);
    const [first, second] = inputsOf(rs);
    const ms = endOf(rs).measurements;
    expect(vision.calls).toBe(3);
    expect(ms.map((m) => [m.question, m.frames])).toEqual([
      ['Is the list shown?', [first!.frames.after]],
      ['Is a dialog open?', [second!.frames.after]],
      ['Is the title cut off?', [second!.frames.after]],
    ]);
    expect(ms[0]!.answer).toMatchObject({ known: true, value: 'yes' });
    expect(ms[1]!.answer).toMatchObject({ known: true, value: 'no' });
    expect(ms[2]!.answer).toMatchObject({ known: false, reason: 'ambiguous' });
  });

  it('a pixel probe says whether the frame changed across its step, without a model', async () => {
    const steps = [press('Menu button'), { kind: 'key' as const, target: {}, value: { key: 'Escape', masked: false } }];
    const wanted = [0, 1].map((at_step) => ({ instrument: 'pixel_probe' as const, question: 'Did the screen change?', at_step }));
    const { run, link, vision } = replay(plan(steps, wanted));
    await run.run();
    const rs = records(link);
    const inputs = inputsOf(rs);
    const ms = endOf(rs).measurements;
    expect(vision.calls).toBe(0);
    expect(ms.map((m) => m.answer)).toMatchObject([
      { known: true, value: 'yes', source: 'pixel_probe' },
      { known: true, value: 'no', source: 'pixel_probe' },
    ]);
    expect(ms[0]!.frames).toEqual([inputs[0]!.frames.before, inputs[0]!.frames.after]);
  });

  it('a timing is the time to the first reaction of its step; a step nothing reacted to has no time', async () => {
    const steps = [press('Menu button'), { kind: 'key' as const, target: {}, value: { key: 'Escape', masked: false } }];
    const wanted = [0, 1].map((at_step) => ({ instrument: 'timing' as const, question: 'How long until the screen reacted?', at_step }));
    const { run, link } = replay(plan(steps, wanted));
    await run.run();
    const ms = endOf(records(link)).measurements;
    expect(ms[0]!.answer).toMatchObject({ known: true, value: { value: expect.any(Number) }, source: 'timing' });
    expect(ms[1]!.answer).toMatchObject({ known: false, reason: 'not_applicable' });
  });

  it('a measurement at a step the replay never reached is not taken', async () => {
    const { run, link, vision } = replay(
      plan(
        [press('Archive button'), press('Menu button')],
        [{ instrument: 'vision_question', question: 'Is the list shown?', at_step: 1 }],
      ),
    );
    await run.run();
    expect(vision.calls).toBe(0);
    expect(endOf(records(link)).measurements).toEqual([]);
  });
});

describe('a replay that cannot start or is stopped', () => {
  it('without a fresh app stops at the first step because of the app: no device action is made', async () => {
    const hands = app();
    const { run, link } = replay(plan(), {
      app: hands,
      assignment: { ...job(plan()), app: { instance_id: APP_INSTANCE, url: null, reset: { url: null, command: null } } },
    });
    await run.run();
    const rs = records(link);
    expect(hands.performed).toEqual([]);
    expect(inputsOf(rs)).toEqual([]);
    const end = endOf(rs);
    expect(end.ended).toMatchObject({ type: 'stopped_at', step: 0, reason: 'app_unhealthy' });
    expect(end.steps).toMatchObject([{ step: 0, input_ids: [], located: { known: false, reason: 'app_unhealthy' } }]);
  });

  it('a step whose kind the hands cannot make stops there, and no input is made up for it', async () => {
    const { run, link, hands } = replay(
      plan([{ kind: 'navigate', target: {}, value: { url: 'https://app.test/settings', masked: false } }, press('Menu button')]),
    );
    await run.run();
    const rs = records(link);
    expect(hands.performed).toEqual([]);
    expect(inputsOf(rs)).toEqual([]);
    expect(endOf(rs).ended).toMatchObject({ type: 'stopped_at', step: 0, reason: 'not_applicable' });
  });

  it('a stopped job ends the attempt at the step it did not make, and the job is cancelled', async () => {
    let stopped = false;
    const hands = app();
    const perform = hands.perform.bind(hands);
    hands.perform = async (a) => {
      await perform(a);
      stopped = true;
    };
    const { run, link } = replay(plan(), { app: hands, isStopped: () => stopped });
    const r = await run.run();
    const end = endOf(records(link));
    expect(end.ended).toMatchObject({ type: 'stopped_at', step: 1 });
    expect(end.steps.map((s) => s.input_ids.length)).toEqual([1, 0]);
    expect(r.status).toBe('cancelled');
  });

  it('the browser is closed when the attempt ends', async () => {
    const { run, hands } = replay(plan());
    await run.run();
    expect(hands.closed).toBe(true);
  });
});

describe('a job that carries a plan of contract 2', () => {
  it('is replayed as that plan, and answers with records only', async () => {
    const a = job(plan());
    expect(isVerifyJob(a)).toBe(true);
    const link = new FakeLink();
    const hands = app();
    const r = await runVerifyJob(
      {
        assignment: a,
        link,
        vision: new VisionOutageGuard(scripted(), () => {}),
        makeHands: async () => hands,
        resetApp: async () => {},
        appUrl: 'http://app.test:3000',
      },
      () => false,
    );
    expect(r).toMatchObject({ status: 'completed', sessions: 0, steps: 0 });
    expect(endOf(records(link)).ended).toEqual({ type: 'completed' });
    expect(link.of('verify.attempt')).toEqual([]);
    expect((link.of('job.status') as { status: string }[]).map((s) => s.status)).toEqual(['running', 'completed']);
  });
});

describe('the start check of a verification job', () => {
  const statuses = (link: FakeLink) => link.of('job.status') as { status: string; infra_error?: { service: string } }[];
  const healths = (link: FakeLink) => link.of('app.health') as { health: { check: string; result: { known: boolean; value?: string } } }[];
  /** Where the health frames stand among the job's durable frames, and where its first record does. */
  const order = (link: FakeLink) => ({
    lastHealth: link.durable.map((d) => d.type).lastIndexOf('app.health'),
    firstRecord: link.durable.map((d) => d.type).indexOf('stream.record'),
  });
  const verify = (hands: App, reachApp: (url: string) => Promise<void>) => {
    const link = new FakeLink();
    const run = runVerifyJob(
      {
        assignment: job(plan()),
        link,
        vision: new VisionOutageGuard(scripted(), () => {}),
        makeHands: async () => hands,
        resetApp: async () => {},
        appUrl: 'http://app.test:3000',
        reachApp,
      },
      () => false,
    );
    return { run, link };
  };

  it('class: a replay checks its app like a discovery job: the reach and the first frame are reported before its first record', async () => {
    const hands = app();
    const reached: string[] = [];
    const { run, link } = verify(hands, async (url) => void reached.push(url));
    const r = await run;
    expect(r.status).toBe('completed');
    expect(reached).toEqual(['http://app.test:3000']);
    expect(healths(link).map((h) => [h.health.check, h.health.result.value])).toEqual([
      ['reachable', 'healthy'],
      ['start_screen', 'healthy'],
    ]);
    const at = order(link);
    expect(at.firstRecord).toBeGreaterThan(at.lastHealth);
    expect(endOf(records(link)).ended).toEqual({ type: 'completed' });
  });

  it('class: an app that shows a blank frame ends the replay blocked with a typed app error, with no step made on it', async () => {
    const hands = app();
    hands.current = solidPng(320, 180, [255, 255, 255], []);
    const { run, link } = verify(hands, async () => {});
    const r = await run;
    expect(r).toMatchObject({ status: 'blocked', infra: { service: 'app' } });
    expect(healths(link).map((h) => [h.health.check, h.health.result.value])).toEqual([
      ['reachable', 'healthy'],
      ['start_screen', 'unhealthy'],
    ]);
    expect(hands.performed).toEqual([]);
    const end = endOf(records(link));
    expect(end.ended).toMatchObject({ type: 'stopped_at', step: 0, reason: 'app_unhealthy' });
    expect(statuses(link).at(-1)).toMatchObject({ status: 'blocked', infra_error: { service: 'app' } });
  });

  it('class: an app that does not answer ends the replay blocked before the browser opens', async () => {
    const hands = app();
    let opened = 0;
    const link = new FakeLink();
    const r = await runVerifyJob(
      {
        assignment: job(plan()),
        link,
        vision: new VisionOutageGuard(scripted(), () => {}),
        makeHands: async () => {
          opened++;
          return hands;
        },
        resetApp: async () => {},
        appUrl: 'http://app.test:3000',
        reachApp: async () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        },
      },
      () => false,
    );
    expect(r).toMatchObject({ status: 'blocked', infra: { service: 'app', kind: 'network' } });
    expect(opened).toBe(0);
    expect(healths(link).map((h) => [h.health.check, h.health.result.value])).toEqual([['reachable', 'unhealthy']]);
    expect(endOf(records(link)).ended).toMatchObject({ type: 'stopped_at', step: 0, reason: 'app_unhealthy' });
  });
});
