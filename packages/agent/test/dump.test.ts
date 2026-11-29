import { SubStep } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { credentialHands } from '../src/masking/index.js';
import { describeActions, type MappedSubSteps, mapExecutions } from '../src/runtime/dump.js';
import { FakeHands, SCREENS } from './helpers/fixtures.js';

const shot = (png: Buffer) => ({ screenshot: { base64: `data:image/png;base64,${png.toString('base64')}` } });

/** Shape of Midscene 1.18's dump for `act("type \"Hello\" in the chat input and press Enter")` (spike S0 §3). */
const executions = [
  { tasks: [{ type: 'Log', status: 'finished' }] },
  {
    tasks: [
      {
        type: 'Planning',
        subType: 'Plan',
        status: 'finished',
        timing: { start: 1_795_000_000_000, cost: 11109 },
        usage: { prompt_tokens: 9900, completion_tokens: 60 },
        uiContext: shot(SCREENS.list),
        output: {
          log: 'Typing "s3cret-pass" into the password field',
          actions: [{ type: 'Input', param: { value: 's3cret-pass' } }],
          yamlFlow: [{ aiInput: '', value: 's3cret-pass', locate: 'the password field' }],
        },
      },
      {
        type: 'Planning',
        subType: 'Locate',
        status: 'finished',
        param: { prompt: 'the password field' },
        output: { element: { center: [810.4, 697], rect: { left: 448, top: 680, width: 724, height: 33 } } },
      },
      {
        type: 'Action Space',
        subType: 'Input',
        status: 'finished',
        timing: { start: 1_795_000_011_200, cost: 2342 },
        param: {
          value: 's3cret-pass',
          locate: { center: [810, 697], prompt: 'the password field', rect: { left: 448, top: 680, width: 724, height: 33 } },
        },
      },
      {
        type: 'Planning',
        subType: 'Plan',
        status: 'finished',
        uiContext: shot(SCREENS.detail),
        output: { log: 'Pressing Enter', actions: [{ type: 'KeyboardPress' }], yamlFlow: [{ aiKeyboardPress: '', keyName: 'Enter' }] },
      },
      { type: 'Action Space', subType: 'KeyboardPress', status: 'finished', param: { keyName: 'Enter' } },
      { type: 'Action Space', subType: 'Scroll', status: 'failed', param: { direction: 'down', distance: 500 }, errorMessage: 'boom' },
      { type: 'Planning', subType: 'Plan', status: 'finished', output: { actions: [], output: 'Message sent' } },
    ],
  },
];

/** A dump as callers get it: reported by hands behind the credential seam (masking/hands.ts). */
async function throughSeam(mapped: MappedSubSteps): Promise<MappedSubSteps> {
  const hands = credentialHands(new FakeHands(SCREENS.list, [{ after: SCREENS.list, mapped }]), [
    { name: 'demo-user', value: 's3cret-pass' },
  ]);
  return (await hands.act('type {{cred:demo-user}}', { timeoutMs: 1000 })).mapped;
}

describe('Midscene dump → SubSteps', () => {
  it('maps plan / locate / action tasks in order with screenshots and tokens', () => {
    const m = mapExecutions(executions, 1);
    expect(m.substeps.map((s) => s.kind)).toEqual(['plan', 'locate', 'action', 'plan', 'action', 'action', 'plan']);
    for (const s of m.substeps) expect(SubStep.parse(s)).toEqual(s);
    expect([...m.planShots.keys()]).toEqual([0, 3]);
    expect(m.tokens).toEqual({ input: 9900, output: 60, calls: 1 });
    const [plan, locate, input, , key, scroll, last] = m.substeps;
    expect(plan!.duration_ms).toBe(11109);
    expect(plan!.started_at).toBe(new Date(1_795_000_000_000).toISOString());
    expect(locate).toMatchObject({
      locate_prompt: 'the password field',
      center: [810, 697],
      rect: { left: 448, top: 680, width: 724, height: 33 },
    });
    expect(input).toMatchObject({ action_type: 'Input', typed_text: 's3cret-pass', locate_prompt: 'the password field' });
    expect(key).toMatchObject({ action_type: 'KeyboardPress', key_name: 'Enter' });
    expect(scroll).toMatchObject({ status: 'failed', error: 'boom', scroll: { direction: 'down', distance_px: 500 } });
    expect(last!.output).toBe('Message sent');
  });

  it('normalises JPEG plan screenshots (what Midscene captures) to PNG', async () => {
    const jpeg = (await import('jpeg-js')).default;
    const data = Buffer.alloc(16 * 16 * 4, 200);
    const jpg = Buffer.from(jpeg.encode({ data, width: 16, height: 16 }, 90).data);
    const m = mapExecutions([
      {
        tasks: [
          {
            type: 'Planning',
            subType: 'Plan',
            status: 'finished',
            uiContext: { screenshot: { base64: `data:image/jpeg;base64,${jpg.toString('base64')}` } },
            output: {},
          },
        ],
      },
    ]);
    const png = m.planShots.get(0)!;
    expect(png.readUInt32BE(0)).toBe(0x89504e47);
  });

  it('records drag-and-drop start and end (from / to locates)', () => {
    const m = mapExecutions([
      {
        tasks: [
          {
            type: 'Action Space',
            subType: 'DragAndDrop',
            status: 'finished',
            param: {
              from: { prompt: 'the "Write tests" card', center: [200, 300] },
              to: { prompt: 'the Done column', center: [900, 320] },
            },
          },
        ],
      },
    ]);
    expect(m.substeps[0]).toMatchObject({
      action_type: 'DragAndDrop',
      center: [200, 300],
      locate_prompt: 'the "Write tests" card',
      to: [900, 320],
      to_locate_prompt: 'the Done column',
    });
    expect(describeActions(m.substeps)).toEqual([`Drag 'the "Write tests" card' to 'the Done column'`]);
  });

  it('never records credential values once the dump has passed the credential hands', async () => {
    expect(JSON.stringify(mapExecutions(executions, 0).substeps)).toContain('s3cret-pass');
    const m = await throughSeam(mapExecutions(executions, 0));
    expect(JSON.stringify(m.substeps)).not.toContain('s3cret-pass');
  });

  it('renders atomic actions for the brain', async () => {
    const m = await throughSeam(mapExecutions(executions, 1));
    expect(describeActions(m.substeps)).toEqual(["Input '{{cred:demo-user}}' into 'the password field'", 'Press Enter', 'Scroll down']);
  });
});

describe('deep-locate nudges', () => {
  it('records the refined tap point on the action sub-step', async () => {
    const { applyNudges } = await import('../src/runtime/browser.js');
    const base = mapExecutions([]).substeps;
    expect(base).toEqual([]);
    const subs = [
      { kind: 'locate', center: [391, 285], rect: null },
      { kind: 'action', center: [391, 285], rect: { left: 269, top: 274, width: 244, height: 22 } },
      { kind: 'action', center: [10, 10], rect: null },
    ] as unknown as Parameters<typeof applyNudges>[0];
    applyNudges(subs, [{ from: [391, 285], to: [400, 288], rect: { left: 330, top: 280, width: 140, height: 16 } }]);
    expect(subs[1]!.center).toEqual([400, 288]);
    expect(subs[1]!.rect).toEqual({ left: 330, top: 280, width: 140, height: 16 });
    expect(subs[0]!.center).toEqual([391, 285]);
    expect(subs[2]!.center).toEqual([10, 10]);
  });
});
