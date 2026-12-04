// Assignments by element id (host/steering.ts, docs/reference/engine-contract.md): control gives a job one target at
// a time. The agent answers each one: executed, with the inputs it made for it, or skipped, with a reason code. The
// element id of the target is copied onto the inputs made for it; the agent never works one out itself.
// An act is for the assignment only when the brain says so with the act. Nothing here reads the words of an instruction.
// Each case names the general class of behaviour it covers. Fake hands and a mocked vision stand in for the browser.
import {
  ASSIGNMENT_PATIENCE,
  Assignment,
  AssignmentResult,
  type ElementId,
  type Input,
  type Known,
  known,
  newRecordId,
  StreamRecord,
  type SubStep,
  unknown,
} from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActOptions, ActOutcome } from '../src/hands/port.js';
import { SessionHost } from '../src/host/session.js';
import { type AssignmentPort, Assignments, type WayWalker } from '../src/host/steering.js';
import { VisionClient } from '../src/vision/client.js';
import { FakeHands, FakeLink, SCREENS, sessionContext, visionEndpoint } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { areaName, CANNED_DESCRIPTION, MockVision } from './helpers/mock-vision.js';

const ELEMENT = 'el_sample_archive' as ElementId;

function assignment(label: string, element: Known<ElementId> = known(ELEMENT, 1, 'engine')): Assignment {
  return Assignment.parse({
    id: newRecordId('assignment'),
    job_id: 'job_test0001',
    target: {
      id: `target ${label}`,
      screen_id: 'screen-1',
      state_id: 'state-1',
      element: { element_id: element },
      label,
      why: { type: 'untried' },
    },
  });
}

/** A port that hands out `list` in order, and keeps the answers. */
function port(list: Assignment[]): AssignmentPort & { results: AssignmentResult[]; asked: number } {
  const p = {
    results: [] as AssignmentResult[],
    asked: 0,
    next: async () => {
      p.asked++;
      return list.shift() ?? null;
    },
    result: (r: AssignmentResult) => void p.results.push(AssignmentResult.parse(r)),
  };
  return p;
}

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

/** Hands whose acts make the scripted device actions and leave the scripted screen. */
class Scripted extends FakeHands {
  constructor(private readonly plan: { devices: SubStep[]; after: Buffer }[]) {
    super(SCREENS.list, []);
  }
  override async act(instruction: string, opts?: ActOptions): Promise<ActOutcome> {
    this.acts.push(instruction);
    if (opts) this.actOpts.push(opts);
    const next = this.plan.shift();
    // As the real port does: say each device action right before it reaches the page.
    for (const d of next?.devices ?? []) await opts?.onInput?.(d.action_type ?? undefined);
    if (next) this.current = next.after;
    return {
      status: 'ok',
      summary: 'done',
      error: null,
      ms: 5,
      mapped: { substeps: next?.devices ?? [], planShots: new Map(), tokens: { input: 0, output: 0, calls: 0 } },
    };
  }
}

let vision: MockVision;
let area = 0;
beforeAll(async () => {
  vision = await new MockVision((req) => {
    if (req.prompt.includes('STRUCTURE')) return JSON.stringify({ ...CANNED_DESCRIPTION, app_area: areaName(++area) });
    if (req.prompt.includes('yes/no question')) return JSON.stringify({ answer: 'yes', explanation: 'it is' });
    return 'OK';
  }).start();
});
afterAll(() => vision.stop());

/**
 * A session that has its first assignment: it comes with the answer to the first act, so one act (a key that changes
 * nothing) is made first. `inputs` and `acts` are the ones made after it.
 */
async function session(list: Assignment[], plan: { devices: SubStep[]; after: Buffer }[]) {
  const link = new FakeLink({ 'screen.identify': memoryMatcher().identify });
  link.assignments = list;
  /** The answers the session sent to control. */
  const assignments = {
    get results() {
      return (link.of('assignment.result') as { result: unknown }[]).map((p) => AssignmentResult.parse(p.result));
    },
  };
  const first = { devices: [action('KeyboardPress', null, { key_name: 'Escape' })], after: SCREENS.list };
  const host = new SessionHost(
    sessionContext({ mode: 'discovery', appInstance: 'inst_sample_1' }),
    new Scripted([first, ...plan]),
    new VisionClient(visionEndpoint(vision.url)),
    link,
    async () => {},
  );
  await host.call('look', {});
  await host.call('act', { instruction: 'press Escape' });
  const records = () => (link.of('stream.record') as { record: unknown }[]).map((p) => StreamRecord.parse(p.record));
  const inputs = (): Input[] =>
    records()
      .flatMap((r) => (r.type === 'input' ? [r.input] : []))
      .slice(1);
  const acts = () =>
    records()
      .flatMap((r) => (r.type === 'act' ? [r.act] : []))
      .slice(1);
  return { host, link, assignments, inputs, acts };
}

const press = (said: string) => ({ devices: [action('Tap', said)], after: SCREENS.detail });

describe('an agent that does something other than its assignment', () => {
  it('leaves the assignment open (it may be on its way), and its inputs carry no assignment', async () => {
    const a = assignment('Archive');
    const { host, assignments, inputs, acts, link } = await session([a], [press('Settings link')]);
    const out = await host.call('act', { instruction: 'click the Settings link' });
    // The act ran: nothing is refused because of an assignment.
    expect(out.rejected ?? null).toBeNull();
    expect(inputs()).toHaveLength(1);
    expect(inputs()[0]!.target).not.toHaveProperty('element_id');
    expect(acts()[0]).not.toHaveProperty('assignment_id');
    expect(assignments.results).toEqual([]);
    expect(out.assignment).toMatchObject({ status: 'pending', element: { label: 'Archive' } });
    // Asked of control once: the assignment is still the open one.
    expect(link.asked).toBe(1);
  });

  it('is not judged by its words: an instruction that names the target is still not for it', async () => {
    const a = assignment('Archive');
    const { host, assignments, inputs } = await session([a], [press('Archive button')]);
    await host.call('act', { instruction: 'click the Archive button' });
    expect(inputs()[0]!.target).not.toHaveProperty('element_id');
    expect(assignments.results).toEqual([]);
  });

  it('can still execute it after acts on the way', async () => {
    const a = assignment('Archive');
    const { host, assignments, inputs } = await session([a], [press('Settings link'), press('Archive button')]);
    await host.call('act', { instruction: 'click the Settings link' });
    await host.call('act', { instruction: 'click the Archive button', for_assignment: true });
    expect(assignments.results).toEqual([{ assignment_id: a.id, result: { type: 'executed', input_ids: [inputs()[1]!.id] } }]);
  });
});

describe('an agent that carries out its assignment', () => {
  it('copies the element id onto the input it makes for it, and answers executed with that input', async () => {
    const a = assignment('Archive');
    const next = assignment('Export');
    const { host, assignments, inputs, acts } = await session([a, next], [press('Archive button')]);
    const out = await host.call('act', { instruction: 'click the Archive button', for_assignment: true });
    const [input] = inputs();
    expect(input!.target.element_id).toEqual(a.target.element.element_id);
    expect(acts()[0]!.assignment_id).toBe(a.id);
    expect(assignments.results).toEqual([{ assignment_id: a.id, result: { type: 'executed', input_ids: [input!.id] } }]);
    // The next target comes with the act's answer.
    expect(out.assignment).toMatchObject({ kind: 'assigned', status: 'new', element: { label: 'Export' } });
  });

  it('an element id the engine does not know stays unknown on the input, with its reason', async () => {
    const a = assignment('Archive', unknown('not_tracked', 'the element was never matched'));
    const { host, inputs } = await session([a], [press('Archive button')]);
    await host.call('act', { instruction: 'click the Archive button', for_assignment: true });
    expect(inputs()[0]!.target.element_id).toMatchObject({ known: false, reason: 'not_tracked' });
  });

  it('with several inputs on places of the screen cannot tell which one was on the element: the id is unknown on each', async () => {
    const a = assignment('Title');
    const { host, assignments, inputs } = await session(
      [a],
      [
        {
          devices: [action('Input', 'Title field', { typed_text: 'abc' }), action('Tap', 'Save button', { center: [300, 200] })],
          after: SCREENS.detail,
        },
      ],
    );
    await host.call('act', { instruction: 'type abc into Title and click Save', for_assignment: true });
    const made = inputs();
    expect(made).toHaveLength(2);
    for (const i of made) expect(i.target.element_id).toMatchObject({ known: false, reason: 'ambiguous' });
    expect(assignments.results[0]).toMatchObject({ result: { type: 'executed', input_ids: made.map((i) => i.id) } });
  });

  it('inputs on one place of the screen (a click into a field, then the text typed there) are on the one element', async () => {
    const a = assignment('Title');
    const { host, inputs } = await session(
      [a],
      [{ devices: [action('Tap', 'Title field'), action('Input', 'Title field', { typed_text: 'abc' })], after: SCREENS.detail }],
    );
    await host.call('act', { instruction: 'type abc into Title', for_assignment: true });
    expect(inputs()).toHaveLength(2);
    for (const i of inputs()) expect(i.target.element_id).toEqual(a.target.element.element_id);
  });

  it('an input that is on no place of the screen (a key) carries no element id', async () => {
    const a = assignment('Archive');
    const { host, inputs } = await session(
      [a],
      [{ devices: [action('Tap', 'Archive button'), action('KeyboardPress', null, { key_name: 'Enter' })], after: SCREENS.detail }],
    );
    await host.call('act', { instruction: 'click Archive and press Enter', for_assignment: true });
    const [tap, key] = inputs();
    expect(tap!.target.element_id).toEqual(a.target.element.element_id);
    expect(key!.target).not.toHaveProperty('element_id');
  });

  it('an act for the assignment that made no input leaves the assignment open', async () => {
    const a = assignment('Archive');
    const { host, assignments } = await session([a], [{ devices: [], after: SCREENS.list }]);
    const out = await host.call('act', { instruction: 'click the Archive button', for_assignment: true });
    expect(assignments.results).toEqual([]);
    expect(out.assignment).toMatchObject({ status: 'pending', element: { label: 'Archive' } });
  });
});

describe('a skip of the brain', () => {
  it('is answered as skipped with its code and its words, and the next assignment is taken', async () => {
    const a = assignment('Archive');
    const next = assignment('Export');
    const { host, assignments } = await session([a, next], []);
    const out = await host.call('skip_target', { reason_code: 'not_visible', reason: 'the Archive button is not on the screen' });
    expect(out.assignment).toMatchObject({ kind: 'assigned', element: { label: 'Export' } });
    expect(assignments.results).toEqual([
      { assignment_id: a.id, result: { type: 'skipped', reason_code: 'not_visible', said: 'the Archive button is not on the screen' } },
    ]);
  });

  it('cannot say the code the agent writes by itself', async () => {
    const { host } = await session([assignment('Archive')], []);
    await expect(host.call('skip_target', { reason_code: 'not_attempted', reason: 'x' } as never)).rejects.toThrow();
  });
});

describe('the assignments of a job (Assignments)', () => {
  it('every assignment gets exactly one answer, and none is asked for while one is open', async () => {
    const [a, b] = [assignment('Archive'), assignment('Export')];
    const p = port([a, b]);
    const as = new Assignments(p, () => {});
    await as.take();
    await as.take();
    expect(p.asked).toBe(1);
    const input = newRecordId('input');
    await as.acted(true, [input]);
    await as.skip('nothing there', 'app_blank');
    await as.skip('nothing there', 'app_blank');
    expect(p.results.map((r) => [r.assignment_id, r.result.type])).toEqual([
      [a.id, 'executed'],
      [b.id, 'skipped'],
    ]);
  });

  it('an agent that keeps acting on other things gives the target back: skipped as not_attempted, once', async () => {
    const [a, b] = [assignment('Archive'), assignment('Export')];
    const p = port([a, b]);
    const as = new Assignments(p, () => {});
    await as.take();
    for (let i = 1; i < ASSIGNMENT_PATIENCE; i++) await as.acted(false, [newRecordId('input')]);
    expect(p.results).toEqual([]);
    await as.acted(false, [newRecordId('input')]);
    expect(p.results).toEqual([
      { assignment_id: a.id, result: { type: 'skipped', reason_code: 'not_attempted', said: expect.any(String) } },
    ]);
    // The count starts again with the next assignment.
    await as.acted(false, [newRecordId('input')]);
    expect(p.results).toHaveLength(1);
    expect(as.label).toBe('Export');
  });

  it('the ids to copy are given only for an act the brain said is for the assignment', async () => {
    const a = assignment('Archive');
    const as = new Assignments(port([a]), () => {});
    expect(as.ids(true)).toBeNull();
    await as.take();
    expect(as.ids(false)).toBeNull();
    expect(as.ids(true)).toEqual({ assignmentId: a.id, elementId: a.target.element.element_id });
  });

  it('an act that made no input answers nothing: the agent did not do something else', async () => {
    const p = port([assignment('Archive')]);
    const as = new Assignments(p, () => {});
    await as.take();
    await as.acted(false, []);
    expect(p.results).toEqual([]);
  });

  it('a source that fails leaves the agent without an assignment, and it is asked again later', async () => {
    const a = assignment('Archive');
    let down = true;
    const failed: unknown[] = [];
    const as = new Assignments(
      {
        next: async () => {
          if (down) throw new Error('control unreachable');
          return a;
        },
        result: () => {},
      },
      (e) => void failed.push(e),
    );
    await as.take();
    expect(as.view()).toBeNull();
    expect(failed).toHaveLength(1);
    down = false;
    await as.take();
    expect(as.view()).toMatchObject({ kind: 'assigned', status: 'new', element: { label: 'Archive' } });
    expect(as.view()?.status).toBe('pending');
  });
});

describe('the way to the screen of an assignment comes with its offer (W05)', () => {
  const hop = {
    kind: 'press',
    label: 'Open reports',
    from_state_id: 'state-0',
    to_state_id: 'state-1',
    to_screen_id: 'screen-1',
    to_screen_name: 'Reports',
  };
  const withWay = (a: Assignment, way: unknown): Assignment =>
    Assignment.parse({ ...a, where: { screen_name: 'Reports', state_name: 'empty', way } });
  const SCREEN = { location: { screen_id: null } } as never;

  function walker(answer: (instruction: string) => object = () => ({ status: 'ok', screen: SCREEN, verification: { verified: true } })) {
    const acts: { instruction: string; run: Parameters<WayWalker['act']>[1] }[] = [];
    const host: WayWalker = {
      act: async (instruction, run) => {
        acts.push({ instruction, run });
        return answer(instruction) as never;
      },
      view: async () => SCREEN,
      stopped: () => {},
    };
    return { acts, host };
  }

  it('the brain sees the screen, its name, the state and that route_to goes there', async () => {
    const a = withWay(assignment('Export'), known([hop], 1, 'map'));
    const assignments = new Assignments(port([a]), () => {});
    await assignments.take();
    expect(assignments.view()).toMatchObject({ screen_id: 'screen-1', screen_name: 'Reports' });
    expect(assignments.view()?.reason).toMatch(/in state "empty".*route_to\("screen-1"\) goes there in 1 step/);
  });

  it('route_to asks for the offer again and walks its way: one act per step, in the label of the control', async () => {
    const a = assignment('Export');
    const p = port([
      withWay(a, unknown('not_tracked')),
      withWay(a, known([hop, { ...hop, label: 'Next page', to_screen_name: undefined }], 1, 'map')),
    ]);
    const assignments = new Assignments(p, () => {});
    await assignments.take();
    const w = walker();
    expect(await assignments.routeTo('screen-1', w.host)).toMatchObject({ outcome: 'arrived', steps_total: 2, failed_at_step: null });
    expect(p.asked).toBe(2);
    expect(w.acts).toEqual([
      {
        instruction: 'click "Open reports"',
        run: { expect: { kind: 'screen', screenId: 'screen-1', name: 'Reports' }, cause: { type: 'route', edge: 'state-0 > state-1' } },
      },
      {
        instruction: 'click "Next page"',
        run: {
          expect: { kind: 'screen', screenId: 'screen-1', name: 'the next screen' },
          cause: { type: 'route', edge: 'state-0 > state-1' },
        },
      },
    ]);
    // The assignment stays open: walking there is not executing it.
    expect(p.results).toEqual([]);
  });

  it('a step that did not lead to its screen stops the walk, and a way control cannot say is no path', async () => {
    const a = assignment('Export');
    const p = port([withWay(a, known([hop, hop], 1, 'map')), withWay(a, known([hop, hop], 1, 'map')), withWay(a, unknown('no_prior'))]);
    const assignments = new Assignments(p, () => {});
    await assignments.take();
    const w = walker(() => ({ status: 'ok', screen: SCREEN, verification: { verified: false } }));
    expect(await assignments.routeTo('screen-1', w.host)).toMatchObject({ outcome: 'failed', steps_total: 2, failed_at_step: 0 });
    expect(w.acts).toHaveLength(1);
    expect(await assignments.routeTo('screen-1', w.host)).toMatchObject({ outcome: 'no_path', steps_total: 0 });
    expect(w.acts).toHaveLength(1);
  });

  it('a screen that is not the assignment’s, and an offer without a way, are left to the session’s own routing', async () => {
    const withoutWay = new Assignments(port([assignment('Export')]), () => {});
    await withoutWay.take();
    expect(await withoutWay.routeTo('screen-1', walker().host)).toBeNull();
    const other = new Assignments(port([withWay(assignment('Export'), known([hop], 1, 'map'))]), () => {});
    await other.take();
    expect(await other.routeTo('screen-9', walker().host)).toBeNull();
  });
});
