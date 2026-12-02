// How a job ends, as control is told (job.ts): one outcome per job, and a job that could not go on because a service
// was out is blocked with that service as the reason. It is never read as a finished run or as a job that broke.
// Each case names the general class of behaviour it covers. Fake hands, a fake brain CLI, a scripted vision caller.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppHealth, InfraError, type InfraErrorKind, type JobAssignment, JobOutcome, StreamRecord } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { solidPng } from '../src/image/png.js';
import { type JobResult, JobRunner, type JobRunnerDeps } from '../src/job.js';
import type { VisionCaller } from '../src/vision/client.js';
import { VisionClient } from '../src/vision/client.js';
import { InfraFailure } from '../src/vision/infra.js';
import { assignment, FakeHands, SCREENS } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));
const BLANK = solidPng(320, 180, [255, 255, 255]);

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision().start();
});
afterAll(() => vision.stop());

/** A vision caller whose service refuses every call the same way. */
function refusing(a: JobAssignment, kind: InfraErrorKind, status: number): VisionCaller {
  return {
    endpoint: a.vision.insight,
    call: async () => {
      throw new InfraFailure(
        InfraError.parse({
          service: 'vision',
          kind,
          http_status: status,
          provider_message: 'the service did not answer',
          endpoint: a.vision.insight.id,
          retry_at: null,
          at: '2026-12-01T10:00:00.000Z',
        }),
      );
    },
  };
}

interface Sent {
  type: string;
  payload: Record<string, unknown>;
}

async function run(
  plan: unknown[],
  over: (a: JobAssignment, stop: () => void) => Partial<JobRunnerDeps> = () => ({}),
  goal = 'Open the first task',
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'job-outcome-'));
  const sent: Sent[] = [];
  const identify = memoryMatcher().identify;
  const link: ControlLink = {
    sendDurable: (type, payload) => void sent.push({ type, payload: payload as Record<string, unknown> }),
    rpc: (async (method: string, params: unknown) => (method === 'screen.identify' ? identify(params as never) : {})) as never,
    putBlob: async () => {},
  };
  const a = assignment(vision.url, { minutes: 5, mission: goal });
  const stop = () => runner.stop(100);
  const runner: JobRunner = new JobRunner({
    assignment: a,
    link,
    agentId: 'agt_mock0001',
    platform: 'linux-container',
    appUrl: 'http://app.test:3000/',
    claudeBin: FAKE_CLAUDE,
    mcpCommand: { command: 'unused', args: [] },
    makeHands: async () => new FakeHands(SCREENS.list, []),
    vision: new VisionClient(a.vision.insight),
    env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
    ...over(a, stop),
  });
  const result: JobResult = await runner.run();
  const outcomes = sent.filter((f) => f.type === 'job.outcome').map((f) => JobOutcome.parse(f.payload.outcome));
  const health = sent.filter((f) => f.type === 'app.health').map((f) => AppHealth.parse(f.payload.health));
  return { result, sent, outcomes, health, a };
}

const LOOKS = [{ tools: Array.from({ length: 12 }, () => ({ name: 'look' })), text: 'Looked.' }];
const DONE = (outcome: string, summary: string) => [{ tools: [{ name: 'look' }, { name: 'done', args: { outcome, summary } }] }];

describe('a mission that ends because a service is out ends blocked with that service as the reason, not completed and not failed', () => {
  it('the vision service keeps failing: blocked, the reason names vision and that it was out', async () => {
    const { outcomes, sent } = await run(LOOKS, (a) => ({ vision: refusing(a, 'server', 503) }));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      type: 'blocked',
      reason: { known: false, reason: 'infra', infra: { service: 'vision', kind: 'outage' } },
    });
    // The outcome is the job's last word.
    expect(sent.at(-1)!.type).toBe('job.outcome');
    expect(sent.at(-1)!.payload.job_id).toBe('job_test0001');
  });

  it('the vision service is out of budget: blocked on the first refusal, and the reason keeps how it failed', async () => {
    const { outcomes } = await run(LOOKS, (a) => ({ vision: refusing(a, 'budget', 402) }));
    expect(outcomes).toEqual([expect.objectContaining({ type: 'blocked' })]);
    expect(outcomes[0]).toMatchObject({ reason: { reason: 'infra', infra: { service: 'vision', kind: 'budget' } } });
  });

  it('the brain service refuses the key: blocked, the reason names the brain', async () => {
    const { outcomes } = await run([{ resultError: 'Not logged in · Please run /login', exitCode: 1 }]);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ type: 'blocked', reason: { reason: 'infra', infra: { service: 'brain', kind: 'auth' } } });
  });

  it('nothing answers at the app: blocked because the app is unhealthy, and the failed reach is reported as app health', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const { outcomes, health, result } = await run(DONE('completed', 'never reached'), () => ({
      reachApp: async () => {
        throw refused;
      },
    }));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ type: 'blocked', reason: { known: false, reason: 'app_unhealthy' } });
    expect(health).toEqual([expect.objectContaining({ check: 'reachable', reporter: 'agent' })]);
    expect(health[0]!.result).toMatchObject({ known: true, value: 'unhealthy' });
    expect(result.steps).toBe(0);
  });
});

describe('every job ends with one outcome', () => {
  it('a mission the agent finished: completed', async () => {
    const { outcomes, result } = await run(DONE('completed', 'Opened the first task.'));
    expect(result.status).toBe('completed');
    expect(outcomes).toEqual([{ type: 'completed' }]);
  });

  it('a mission the agent stopped by its own decision: gave up, in its words', async () => {
    for (const said of ['gave_up', 'blocked']) {
      const { outcomes } = await run(DONE(said, 'The Save button never reacted.'));
      expect(outcomes).toEqual([{ type: 'gave_up', said: 'The Save button never reacted.' }]);
    }
  });

  it('a job that broke before it started: failed with the error, and no reason', async () => {
    const { outcomes, result } = await run(DONE('completed', 'ok'), () => ({ workDir: '/dev/null/not-a-dir' }));
    expect(result.status).toBe('failed');
    expect(outcomes).toEqual([{ type: 'failed', error: result.detail }]);
  });

  it('a job that was stopped: cancelled', async () => {
    const { outcomes } = await run([{ tools: [{ name: 'look' }], hang: true }], (_a, stop) => ({
      makeHands: async () => {
        setTimeout(stop, 1500);
        return new FakeHands(SCREENS.list, []);
      },
    }));
    expect(outcomes).toEqual([{ type: 'cancelled' }]);
  });
});

describe('the app is checked before any mission step', () => {
  it('a start screen that shows something is reported healthy, for the app instance the job uses', async () => {
    const { health, a } = await run(DONE('completed', 'ok'), (x) => {
      x.app = { instance_id: 'inst_sample_1', url: 'http://app.test:3000/', reset: { url: null, command: null } };
      return {};
    });
    expect(a.app?.instance_id).toBe('inst_sample_1');
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({ app_instance: 'inst_sample_1', check: 'start_screen', reporter: 'agent' });
    expect(health[0]!.result).toMatchObject({ known: true, value: 'healthy', source: 'blank_frame_probe' });
  });

  it('a blank frame at the start is reported unhealthy, and the mission makes no step', async () => {
    const { health, outcomes, result, sent } = await run(DONE('completed', 'ok'), () => ({
      makeHands: async () => new FakeHands(BLANK, []),
    }));
    expect(health).toHaveLength(1);
    expect(health[0]!.result).toMatchObject({ known: true, value: 'unhealthy' });
    expect(outcomes).toEqual([expect.objectContaining({ type: 'blocked' })]);
    expect(outcomes[0]).toMatchObject({ reason: { known: false, reason: 'app_unhealthy' } });
    expect(result.steps).toBe(0);
    expect(sent.filter((f) => f.type === 'step')).toEqual([]);
  });

  it('a frame that cannot be taken is an unknown health, never healthy or unhealthy, and the mission goes on', async () => {
    const { health, outcomes } = await run(DONE('completed', 'ok'), () => ({
      makeHands: async () => {
        const hands = new FakeHands(SCREENS.list, []);
        let first = true;
        const shot = hands.screenshot.bind(hands);
        hands.screenshot = async () => {
          if (first) {
            first = false;
            throw new Error('the page was closed');
          }
          return shot();
        };
        return hands;
      },
    }));
    expect(health).toHaveLength(1);
    expect(health[0]!.result).toMatchObject({ known: false, reason: 'not_read' });
    expect(outcomes).toEqual([{ type: 'completed' }]);
  });

  it('a blank frame after sign-in is reported unhealthy before any further mission step', async () => {
    const plan = [
      {
        tools: [
          { name: 'look' },
          { name: 'act', args: { instruction: 'type {{cred:demo-user}} into the password field' } },
          { name: 'act', args: { instruction: 'click the Sign in button' } },
          { name: 'act', args: { instruction: 'click the first task' } },
          { name: 'done', args: { outcome: 'completed', summary: 'Opened the first task.' } },
        ],
      },
    ];
    let hands = new FakeHands(SCREENS.list, []);
    const { health, outcomes, result } = await run(plan, () => ({
      makeHands: async () => {
        hands = new FakeHands(SCREENS.list, [{ after: SCREENS.detail }, { after: BLANK }, { after: SCREENS.list }]);
        return hands;
      },
    }));
    expect(health.map((h) => h.result)).toMatchObject([
      { known: true, value: 'healthy' },
      { known: true, value: 'unhealthy' },
    ]);
    expect(new Set(health.map((h) => h.check))).toEqual(new Set(['start_screen']));
    // The step after the sign-in was never made: the device was not asked for it.
    expect(hands.acts).toHaveLength(2);
    expect(result.status).toBe('blocked');
    expect(outcomes).toEqual([expect.objectContaining({ type: 'blocked' })]);
    expect(outcomes[0]).toMatchObject({ reason: { known: false, reason: 'app_unhealthy' } });
  });

  it('a sign-in that leaves a screen with something on it is reported healthy, and the mission goes on', async () => {
    const plan = [
      {
        tools: [
          { name: 'look' },
          { name: 'act', args: { instruction: 'type {{cred:demo-user}} into the password field' } },
          { name: 'act', args: { instruction: 'click the Sign in button' } },
          { name: 'done', args: { outcome: 'completed', summary: 'Signed in.' } },
        ],
      },
    ];
    const { health, outcomes } = await run(plan, () => ({
      makeHands: async () => new FakeHands(SCREENS.list, [{ after: SCREENS.detail }, { after: SCREENS.list }]),
    }));
    expect(health.map((h) => h.result)).toMatchObject([
      { known: true, value: 'healthy' },
      { known: true, value: 'healthy' },
    ]);
    expect(outcomes).toEqual([{ type: 'completed' }]);
  });
});

describe('every input carries its app instance', () => {
  it('the inputs of a job are made on the app instance the job was given', async () => {
    const plan = [
      {
        tools: [
          { name: 'look' },
          { name: 'scroll', args: { direction: 'down' } },
          { name: 'done', args: { outcome: 'completed', summary: 'Scrolled.' } },
        ],
      },
    ];
    const { sent } = await run(plan, (a) => {
      a.app = { instance_id: 'inst_sample_1', url: 'http://app.test:3000/', reset: { url: null, command: null } };
      return {};
    });
    const inputs = sent.flatMap((f) => {
      if (f.type !== 'stream.record') return [];
      const record = StreamRecord.parse(f.payload.record);
      return record.type === 'input' ? [record.input] : [];
    });
    expect(inputs.length).toBeGreaterThan(0);
    expect(new Set(inputs.map((i) => i.environment.app_instance))).toEqual(new Set(['inst_sample_1']));
  });
});
