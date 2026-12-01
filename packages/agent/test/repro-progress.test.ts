// The replayer sends `repro.progress` (not durable) as it goes: reset, each step of the path, the symptom check.
// Control's hub keeps the latest one per job for the finding's page. A fake app, a fake link and a mocked vision.
import { type JobAssignment, type ReplayAction, ReproProgress, type ReproStep } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fencedLink } from '../src/host/link.js';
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

class ProgressLink extends FakeLink {
  readonly progress: ReproProgress[] = [];
  sendProgress(p: ReproProgress): void {
    this.progress.push(ReproProgress.parse(p));
  }
}

class App extends FakeHands {
  constructor() {
    super(SCREENS.list, []);
    this.locations = [{ match: 'Edit', rect: { left: 130, top: 40, width: 20, height: 20 } }];
  }
  async perform(_a: ReplayAction): Promise<void> {
    this.current = SCREENS.dialog;
  }
}

const step = (trigger: boolean, expected: string | null): ReproStep => ({
  instruction: 'click Edit',
  transition_id: null,
  expected_screen_id: null,
  expected_screen_name: expected,
  trigger,
  actions: [{ action_type: 'Tap', center: [140, 50], text: null, key: null, scroll: null, locate_prompt: 'Edit' }],
  expected_phash: null,
  from_screen: trigger ? { screen_id: null, name: 'List', phash: perceptualHash(SCREENS.list) } : null,
});

function runner(link: FakeLink) {
  const a = assignment('http://127.0.0.1:9/v1');
  const asg: JobAssignment = {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: {
      finding_id: 'fnd_test0001',
      path: [step(true, 'Edit dialog')],
      symptom_check: 'Is the edit dialog open?',
      crop_hint: null,
      attempts: 2,
      purpose: 'confirm',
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
  });
}

describe('repro.progress', () => {
  it('is sent for the reset, each step and the check, per attempt', async () => {
    const link = new ProgressLink();
    await runner(link).run();
    expect(link.progress.map((p) => [p.attempt, p.phase, p.step, p.steps, p.expected_screen])).toEqual([
      [0, 'reset', null, 0, null],
      [0, 'replay', 0, 1, 'Edit dialog'],
      [0, 'check', null, 0, null],
      [1, 'reset', null, 0, null],
      [1, 'replay', 0, 1, 'Edit dialog'],
      [1, 'check', null, 0, null],
    ]);
    expect(link.progress.every((p) => p.job_id === link.progress[0]!.job_id && p.finding_id === 'fnd_test0001' && p.attempts === 2)).toBe(
      true,
    );
  });

  it('a link without it (tests, older hosts) runs the same', async () => {
    const link = new FakeLink();
    const r = await runner(link).run();
    expect(r.detail).toBe('2/2 attempts reproduced');
  });

  it('stops once the job has ended (fenced link)', () => {
    const inner = new ProgressLink();
    const { link, shut } = fencedLink(inner, () => {});
    const p = {
      job_id: 'job_test0001',
      finding_id: 'fnd_test0001',
      attempt: 0,
      attempts: 1,
      phase: 'reset',
      step: null,
      steps: 0,
      expected_screen: null,
    } as const;
    link.sendProgress?.(p);
    shut();
    link.sendProgress?.(p);
    expect(inner.progress).toHaveLength(1);
  });
});
