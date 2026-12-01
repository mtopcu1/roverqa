// A replay sends one action fact per replayed step (source `replay`), measured like discovery's: one fact session per
// fresh browser, the before and after frames stored. A fake app, a fake link and a mocked vision.
import { ActionFact, type JobAssignment, type ReplayAction, type ReproStep } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { perceptualHash } from '../src/image/png.js';
import { ReproRunner } from '../src/repro/runner.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, FakeLink, SCREENS, visionEndpoint } from './helpers/fixtures.js';
import { MockVision } from './helpers/mock-vision.js';

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision(() => JSON.stringify({ answer: 'yes', explanation: 'the dialog is open' })).start();
});
afterAll(() => vision.stop());

class App extends FakeHands {
  // The contract's smallest viewport is 320×240; the screens stay the fixture's.
  override readonly viewport = { width: 1280, height: 720 };
  constructor() {
    super(SCREENS.list, []);
    this.locations = [{ match: 'Edit', rect: { left: 130, top: 40, width: 20, height: 20 } }];
  }
  async perform(_a: ReplayAction): Promise<void> {
    this.current = SCREENS.dialog;
  }
}

const step = (target: string): ReproStep => ({
  instruction: `click ${target}`,
  transition_id: null,
  expected_screen_id: null,
  expected_screen_name: 'Edit dialog',
  trigger: true,
  actions: [{ action_type: 'Tap', center: [140, 50], text: null, key: null, scroll: null, locate_prompt: target }],
  expected_phash: null,
  from_screen: { screen_id: null, name: 'List', phash: perceptualHash(SCREENS.list) },
});

function runner(link: FakeLink, o: { facts?: boolean; target?: string; baselineMs?: number } = {}) {
  const a = assignment('http://127.0.0.1:9/v1');
  const asg: JobAssignment = {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    pinning: { ...a.pinning, build_id: 'v2.4.1+build.88' },
    repro: {
      finding_id: 'fnd_test0001',
      path: [step(o.target ?? 'Edit')],
      symptom_check: 'Is the edit dialog open?',
      crop_hint: null,
      attempts: 2,
      purpose: 'shorten',
      hypothesis_id: null,
      reset: { url: null, command: null },
      title: 't',
      expected: 'e',
      actual: 'a',
      reported_steps: 's',
    },
  };
  let t = 0;
  return new ReproRunner({
    assignment: asg,
    link,
    agentId: 'agt_mock0001',
    vision: new VisionClient(visionEndpoint(vision.url)),
    makeHands: async () => new App(),
    resetApp: async () => {},
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    ...(o.facts === false ? { facts: false } : {}),
    ...(o.baselineMs !== undefined ? { baselineMs: o.baselineMs } : {}),
  });
}

const facts = (link: FakeLink) => (link.of('action.fact') as { fact: ActionFact }[]).map((p) => ActionFact.parse(p.fact));

describe('replay action facts', () => {
  it('one per replayed step, source replay, no session but one attempt per fresh browser, frames stored', async () => {
    const link = new FakeLink();
    await runner(link).run();
    const f = facts(link);
    expect(f).toHaveLength(2);
    expect(f.map((x) => [x.source, x.seq, x.plan_id, x.step_id, x.act_status, x.outcome, x.settle])).toEqual([
      ['replay', 1, null, null, 'ok', 'exit', 'settled'],
      ['replay', 1, null, null, 'ok', 'exit', 'settled'],
    ]);
    expect(f.map((x) => [x.session_id, x.attempt])).toEqual([
      [null, 0],
      [null, 1],
    ]);
    expect(f[0]!.job_id).toBe(f[1]!.job_id);
    expect(f[0]!.action).toMatchObject({ kind: 'click', instruction: 'click Edit', target: 'Edit' });
    expect(f[0]!.located).toMatchObject({ prompt: 'Edit', center: [140, 50] });
    expect(f[0]!.timestamps.first_reaction_at).not.toBeNull();
    // The run's build of the app.
    expect(f.map((x) => x.environment.app_version)).toEqual(['v2.4.1+build.88', 'v2.4.1+build.88']);
    for (const x of f) {
      expect(link.blobs.has(x.before.sha256)).toBe(true);
      expect(link.blobs.has(x.after!.sha256)).toBe(true);
    }
  });

  it('the trigger, the first act on its screen in each fresh browser, has a stored baseline frame; 0 = none', async () => {
    const link = new FakeLink();
    await runner(link).run();
    for (const x of facts(link)) {
      expect(x.baseline?.delay_ms).toBe(300);
      expect(link.blobs.has(x.baseline!.image.sha256)).toBe(true);
    }
    const off = new FakeLink();
    await runner(off, { baselineMs: 0 }).run();
    expect(facts(off).map((x) => x.baseline)).toEqual([undefined, undefined]);
  });

  it('a step whose target is not found sends a failed fact without an after frame', async () => {
    const link = new FakeLink();
    await runner(link, { target: 'Missing' }).run();
    const failed = facts(link).filter((x) => x.act_status === 'failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((x) => x.after === null && x.outcome === null && x.settle === 'no_reaction')).toBe(true);
  });

  it('facts: false sends none', async () => {
    const link = new FakeLink();
    const r = await runner(link, { facts: false }).run();
    expect(r.detail).toBe('2/2 attempts reproduced');
    expect(facts(link)).toEqual([]);
  });
});
