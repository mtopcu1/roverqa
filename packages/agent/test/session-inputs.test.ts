// The session's stream (host/session.ts): every device action the agent makes during a mission leaves one input,
// whoever asked for it: the brain's act, a scroll, a reload, a hover probe of the agent's own, a hop of a known route.
// Each case names the general class of UI behaviour it covers. Fake hands count the device actions they are asked for.
import { checkStreams, type Input, StreamRecord, type SubStep } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inputKindOf } from '../src/hands/index.js';
import { SessionHost } from '../src/host/session.js';
import { solidPng } from '../src/image/png.js';
import type { ActOptions, ActOutcome } from '../src/runtime/hands.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

const APP = 'net:http://app.test:3000';
const ROW = { left: 130, top: 40, width: 20, height: 20 };

function action(action_type: string, prompt: string | null, extra: Partial<SubStep> = {}): SubStep {
  return {
    index: 0,
    kind: 'action',
    status: 'finished',
    started_at: new Date().toISOString(),
    duration_ms: 5,
    thought: null,
    output: null,
    yaml_flow: null,
    screenshot: null,
    observation_id: null,
    locate_prompt: prompt,
    center: prompt ? [ROW.left + 10, ROW.top + 10] : null,
    rect: prompt ? ROW : null,
    action_type,
    typed_text: null,
    key_name: null,
    scroll: null,
    tokens: null,
    error: null,
    ...extra,
  };
}

/** One scripted act: the device actions it makes and the screen it leaves. */
interface Scripted {
  devices: SubStep[];
  after: Buffer;
}

/** Hands that count every device action they are asked for, by the device's own name. */
class Counting extends FakeHands {
  readonly device: string[] = [];
  constructor(
    start: Buffer,
    private readonly plan: Scripted[],
  ) {
    super(start, []);
  }
  private run(): ActOutcome {
    const next = this.plan.shift();
    if (next) {
      this.current = next.after;
      for (const s of next.devices) if (s.action_type) this.device.push(s.action_type);
    }
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 5,
      mapped: { substeps: next?.devices ?? [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
    };
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    if (opts) this.actOpts.push(opts);
    return this.run();
  }
  override async replay(entries: Record<string, unknown>[]): Promise<ActOutcome> {
    this.replays.push(entries);
    return this.run();
  }
  override async scroll(direction: string, amount: string): Promise<void> {
    this.device.push('Scroll');
    await super.scroll(direction, amount);
  }
  override async hoverAt(point: [number, number]): Promise<void> {
    this.device.push('Hover');
    await super.hoverAt(point);
  }
  override async parkPointer(): Promise<void> {
    this.device.push('Hover');
    await super.parkPointer();
  }
}

let vision: MockVision;
let area = 0;
beforeAll(async () => {
  vision = await new MockVision((req) => {
    if (req.prompt.includes('STRUCTURE')) {
      area++;
      return JSON.stringify({
        ...CANNED_DESCRIPTION,
        app_area: areaName(area),
        elements: ['Archive|button|main list|high', 'sort arrow|icon|main list|low'],
      });
    }
    if (req.prompt.includes('yes/no question')) return JSON.stringify({ answer: 'yes', explanation: 'it is' });
    return 'OK';
  }).start();
});
afterAll(() => vision.stop());

function make(plan: Scripted[], rpcs: ConstructorParameters<typeof FakeLink>[0] = {}, appInstance: string | null = APP) {
  const hands = new Counting(SCREENS.list, plan);
  const link = new FakeLink({ 'screen.identify': memoryMatcher().identify, ...rpcs });
  const host = new SessionHost(
    sessionContext({ mode: 'mission', ...(appInstance ? { appInstance } : {}) }),
    hands,
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  return { host, hands, link };
}

const records = (link: FakeLink): StreamRecord[] =>
  (link.of('stream.record') as { record: unknown }[]).map((p) => StreamRecord.parse(p.record));
const inputsOf = (rs: StreamRecord[]): Input[] => rs.flatMap((r) => (r.type === 'input' ? [r.input] : []));
const kindsOf = (devices: string[]) => devices.map((d) => inputKindOf(d));

describe('every device action during a mission appears as an input', () => {
  it('an act, a reload, a scroll and a hover probe each leave their inputs, in the order the device ran them', async () => {
    const { host, hands, link } = make([
      { devices: [action('Tap', 'Archive button')], after: SCREENS.detail },
      { devices: [action('Reload', null)], after: SCREENS.list },
    ]);
    const sortRect = { left: 200, top: 60, width: 16, height: 16 };
    hands.locations = [{ match: 'sort arrow', rect: sortRect }];
    hands.hoverShots = [
      {
        rect: sortRect,
        shot: solidPng(320, 180, [240, 240, 240], [{ rect: { left: 190, top: 50, width: 40, height: 36 }, rgb: [0, 0, 255] }]),
      },
    ];
    await host.call('look', {});
    await host.call('act', { instruction: 'click the Archive button' });
    await host.call('act', { instruction: 'reload the page' });
    await host.call('scroll', { direction: 'down' });
    await host.call('checklist', {});

    const rs = records(link);
    const inputs = inputsOf(rs);
    expect(hands.device).toEqual(['Tap', 'Reload', 'Scroll', 'Hover', 'Hover', 'Hover']);
    expect(inputs.map((i) => i.kind)).toEqual(kindsOf(hands.device));
    expect(inputs.map((i) => i.seq)).toEqual(inputs.map((_, k) => k));
    expect(inputs.map((i) => i.cause.type)).toEqual(['brain', 'brain', 'brain', 'probe', 'probe', 'probe']);
    expect(new Set(inputs.map((i) => i.environment.app_instance))).toEqual(new Set([APP]));
    // One stream with no holes: each input starts on the frame the one before it left.
    expect(checkStreams(rs).problems).toEqual([]);
    expect(rs.filter((r) => r.type === 'gap' || r.type === 'rejected')).toEqual([]);
    // Every frame an input names can be fetched.
    for (const i of inputs) {
      expect(link.blobs.has(i.frames.before)).toBe(true);
      expect(link.blobs.has(i.frames.after)).toBe(true);
    }
  });

  it('a scroll that moves nothing still leaves its input, with no reaction seen', async () => {
    const { host, link } = make([]);
    await host.call('look', {});
    await host.call('scroll', { direction: 'down', amount: 'to_end' });
    const [scroll] = inputsOf(records(link));
    expect(scroll).toMatchObject({ kind: 'scroll', cause: { type: 'brain' } });
    expect(scroll!.frames.before).toBe(scroll!.frames.after);
    expect(scroll!.reaction.first.type).toBe('none_within');
  });

  it('a hover probe that shows feedback is three pointer moves, and the frames between them join up', async () => {
    const { host, hands, link } = make([]);
    const sortRect = { left: 200, top: 60, width: 16, height: 16 };
    hands.locations = [{ match: 'sort arrow', rect: sortRect }];
    hands.hoverShots = [
      {
        rect: sortRect,
        shot: solidPng(320, 180, [240, 240, 240], [{ rect: { left: 190, top: 50, width: 40, height: 36 }, rgb: [0, 0, 255] }]),
      },
    ];
    await host.call('look', {});
    await host.call('checklist', {});
    const rs = records(link);
    const [park, hover, away] = inputsOf(rs);
    expect([park, hover, away].map((i) => i?.kind)).toEqual(['hover', 'hover', 'hover']);
    expect(hover!.target).toMatchObject({ point: { x: 208, y: 68 }, said: expect.stringContaining('sort arrow') });
    // The feedback came with the pointer and went with it.
    expect(hover!.frames.before).not.toBe(hover!.frames.after);
    expect(away!.frames.after).toBe(park!.frames.before);
    expect(checkStreams(rs).problems).toEqual([]);
    // The probe is one decision of the agent: one act spans its inputs.
    const acts = rs.flatMap((r) => (r.type === 'act' ? [r.act] : []));
    expect(acts).toHaveLength(1);
    expect(acts[0]).toMatchObject({ first_seq: 0, last_seq: 2 });
  });

  it('a hop of a known route leaves its inputs with the route as their cause', async () => {
    const { host, link } = make([{ devices: [action('Tap', 'Tasks')], after: SCREENS.detail }], {
      'memory.route': () => ({
        path: [
          {
            transition_id: 'trn_test0001',
            from_screen_id: 'scr_mock0001',
            to_screen_id: 'scr_mock0002',
            action: 'tap "Tasks"',
            replay: [],
          },
        ],
        from_start: false,
      }),
    });
    await host.call('look', {});
    await host.call('route_to', { screen_id: 'scr_mock0002' });
    const inputs = inputsOf(records(link));
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ kind: 'press', cause: { type: 'route', edge: 'trn_test0001' } });
  });
});

describe('the words of the agent travel as said', () => {
  it('an act carries the instruction and the thought before it, word for word', async () => {
    const { host, link } = make([{ devices: [action('Tap', 'Archive button')], after: SCREENS.detail }]);
    await host.call('look', {});
    host.setBrainThought('The Archive button should move the row to the archive. Trying it.');
    await host.call('act', { instruction: 'click the Archive button' });
    const acts = records(link).flatMap((r) => (r.type === 'act' ? [r.act] : []));
    expect(acts).toHaveLength(1);
    expect(acts[0]!.said).toEqual({
      instruction: 'click the Archive button',
      thought: 'The Archive button should move the row to the archive. Trying it.',
    });
    expect(inputsOf(records(link))[0]!.target.said).toBe('Archive button');
  });

  it('a credential the agent typed never travels: the reference does', async () => {
    const { host, link } = make([
      { devices: [action('Input', 'password field', { typed_text: '{{cred:demo-user}}' })], after: SCREENS.detail },
    ]);
    await host.call('look', {});
    await host.call('act', { instruction: 'type {{cred:demo-user}} into the password field' });
    const all = JSON.stringify(link.of('stream.record'));
    expect(all).not.toContain('s3cret-pass');
    expect(inputsOf(records(link))[0]!.value).toMatchObject({ masked: true });
  });
});

describe('a session without a known app instance', () => {
  it('writes no stream: an input must say where it was made', async () => {
    const { host, link } = make([{ devices: [action('Tap', 'Archive button')], after: SCREENS.detail }], {}, null);
    await host.call('look', {});
    await host.call('act', { instruction: 'click the Archive button' });
    expect(link.of('stream.record')).toEqual([]);
  });
});
