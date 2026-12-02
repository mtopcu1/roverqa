// Fresh app at every session start: the agent resets its app before a discovery or mission session's first step,
// records it on the session, and refuses to start a session when a configured reset fails.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentSession, type AppAssignment, type JobAssignment } from '@roverqa/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReachFn } from '../src/app-reach.js';
import { AppResetError, freshStart } from '../src/app-reset.js';
import type { ControlLink } from '../src/host/link.js';
import { continuePrompt, JobRunner } from '../src/job.js';
import { VisionClient } from '../src/vision/client.js';
import { assignment, FakeHands, SCREENS } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { MockVision } from './helpers/mock-vision.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));
const APP: AppAssignment = {
  instance_id: 'app-1',
  url: 'http://app-1:8080/',
  reset: { url: 'http://app-1:8080/__reset', command: null },
};

let vision: MockVision;
beforeAll(async () => {
  vision = await new MockVision().start();
});
afterAll(async () => {
  await vision.stop();
});

function recordingLink() {
  const sent: { type: string; payload: unknown }[] = [];
  const matcher = memoryMatcher();
  const link: ControlLink = {
    sendDurable: (type, payload) => {
      sent.push({ type, payload });
    },
    // Like an unreachable control for everything but screen identity: callers degrade.
    rpc: (async (m: string, p: unknown) => {
      if (process.env.DEBUG_JOB) console.log('rpc', m);
      if (m === 'screen.identify') return matcher.identify(p);
      throw Object.assign(new Error(`no mock for ${m}`), { code: 'unavailable' });
    }) as never,
    putBlob: () => {},
  };
  return { link, sent };
}

function setup(
  app: AppAssignment | null,
  plan: unknown[],
  reset: (r: AppAssignment['reset']) => Promise<void>,
  opts: { discovery?: boolean; maxMinutes?: number; reachApp?: ReachFn } = {},
) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fresh-'));
  const a: JobAssignment = { ...assignment(vision.url, opts.discovery ? {} : { mission: 'Open the first task' }), app };
  const { link, sent } = recordingLink();
  const order: string[] = [];
  const hands: FakeHands[] = [];
  const runner = new JobRunner({
    assignment: a,
    link,
    agentId: 'agt_mock0001',
    platform: 'linux-container',
    appUrl: 'http://127.0.0.1:1/',
    claudeBin: FAKE_CLAUDE,
    mcpCommand: { command: 'unused', args: [] },
    makeHands: async () => {
      order.push('browser');
      const h = new FakeHands(SCREENS.list, []);
      hands.push(h);
      return h;
    },
    resetApp: async (r) => {
      order.push('reset');
      await reset(r);
    },
    vision: new VisionClient(a.vision.insight),
    ...(opts.maxMinutes ? { maxMinutes: opts.maxMinutes } : {}),
    ...(opts.reachApp ? { reachApp: opts.reachApp } : {}),
    log: process.env.DEBUG_JOB ? (m) => console.log(m) : undefined,
    env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
  });
  const sessions = () =>
    sent.filter((f) => f.type === 'session.started').map((f) => AgentSession.parse((f.payload as { session: unknown }).session));
  return { runner, sent, order, hands, sessions };
}

const done = { tools: [{ name: 'look' }, { name: 'done', args: { outcome: 'completed', summary: 'ok' } }] };

describe('fresh app at session start', () => {
  it('resets the app before the session, then opens the browser, and records started_fresh', async () => {
    const resets: AppAssignment['reset'][] = [];
    const t = setup(APP, [done], async (r) => {
      resets.push(r);
    });
    const r = await t.runner.run();
    expect(r.status).toBe('completed');
    expect(resets).toEqual([APP.reset]);
    expect(t.order).toEqual(['reset', 'browser']);
    const [s] = t.sessions();
    expect(s).toMatchObject({ started_fresh: true, app_instance_id: 'app-1', environment: { fresh_app: true } });
    expect(Date.parse(s!.app_reset_at!)).toBeGreaterThan(0);
  });

  it('a discovery session records started_fresh too', async () => {
    // Discovery runs until its deadline (done is refused before it): a short one ends the job.
    const t = setup(APP, [{ tools: [{ name: 'look' }], hang: true }], async () => {}, { discovery: true, maxMinutes: 0.03 });
    await t.runner.run();
    expect(t.order).toEqual(['reset', 'browser']);
    expect(t.sessions()[0]).toMatchObject({ started_fresh: true, app_instance_id: 'app-1', environment: { fresh_app: true } });
  });

  it('every session starts fresh: a continuation after the context cutoff resets again in a new browser', async () => {
    const t = setup(APP, [{ tools: [{ name: 'look' }], context: 180_000 }, done], async () => {});
    const r = await t.runner.run();
    expect(r).toMatchObject({ status: 'completed', sessions: 2 });
    expect(t.order).toEqual(['reset', 'browser', 'reset', 'browser']);
    expect(t.hands[0]!.closed).toBe(true);
    expect(t.sessions().map((s) => [s.index, s.started_fresh])).toEqual([
      [1, true],
      [2, true],
    ]);
    expect(continuePrompt(true)).toMatch(/fresh app.*signed out/);
  });

  it('refuses to start the session when the reset fails: the job fails with a clear error', async () => {
    const t = setup(APP, [done], async () => {
      throw new Error('app reset http://app-1:8080/__reset answered 500');
    });
    const r = await t.runner.run();
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/^app reset failed \(http:\/\/app-1:8080\/__reset: .*500\); the session did not start$/);
    expect(t.order).toEqual(['reset']);
    expect(t.sessions()).toEqual([]);
    expect(t.sent.filter((f) => f.type === 'job.status').at(-1)!.payload).toMatchObject({ status: 'failed' });
  });

  it('without a configured reset the session starts on the app as it is (started_fresh false)', async () => {
    const t = setup({ ...APP, reset: { url: null, command: null } }, [done], async () => {
      throw new Error('must not be called');
    });
    expect((await t.runner.run()).status).toBe('completed');
    expect(t.order).toEqual(['browser']);
    expect(t.sessions()[0]).toMatchObject({ started_fresh: false, app_reset_at: null, environment: { fresh_app: false } });
  });

  it('a reset that never answers fails like any other', async () => {
    await expect(freshStart(APP, () => new Promise(() => {}), 20)).rejects.toBeInstanceOf(AppResetError);
    await expect(freshStart({ ...APP, reset: { url: null, command: 'exit 3' } })).rejects.toThrow(/command `exit 3`.*did not start/);
  });

  it('a reset URL that nothing answers ends the job blocked with a typed app error', async () => {
    const t = setup(APP, [done], async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    const r = await t.runner.run();
    expect(r.status).toBe('blocked');
    expect(r.infra).toMatchObject({ service: 'app', kind: 'network', endpoint: 'http://app-1:8080/__reset' });
    expect(r.detail).toMatch(/^app reset failed \(http:\/\/app-1:8080\/__reset: ECONNREFUSED\)/);
    const status = t.sent.filter((f) => f.type === 'job.status').at(-1)!.payload;
    expect(status).toMatchObject({ status: 'blocked', infra_error: { service: 'app' } });
    expect(t.sessions()).toEqual([]);
  });

  it('an app that does not answer at job start ends the job blocked before the reset', async () => {
    const reached: string[] = [];
    const t = setup(APP, [done], async () => {}, {
      reachApp: async (url) => {
        reached.push(url);
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
      },
    });
    const r = await t.runner.run();
    expect(reached).toEqual(['http://127.0.0.1:1/']);
    expect(r).toMatchObject({ status: 'blocked', infra: { service: 'app', kind: 'network', endpoint: 'http://127.0.0.1:1/' } });
    expect(t.order).toEqual([]);
  });

  it('an app that answers, whatever the status, is reached once per job', async () => {
    let reaches = 0;
    const t = setup(APP, [{ tools: [{ name: 'look' }], context: 180_000 }, done], async () => {}, {
      reachApp: async () => {
        reaches++;
      },
    });
    expect((await t.runner.run()).status).toBe('completed');
    expect(reaches).toBe(1);
  });
});
