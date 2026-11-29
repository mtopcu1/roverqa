// A vision outage during exploration ends the job `failed` with the reason, instead of a clean-looking `completed`
// with nothing found; a suspect whose gate check can't run is still sent to control, not dropped.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobAssignment } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { JobRunner } from '../src/job.js';
import type { VisionCaller, VisionCallResult } from '../src/vision/client.js';
import { VISION_OUTAGE_LIMIT, VisionOutageGuard } from '../src/vision/outage.js';
import { assignment, FakeHands, SCREENS } from './helpers/fixtures.js';
import { memoryMatcher } from './helpers/mock-control.js';
import { defaultResponder } from './helpers/mock-vision.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./helpers/fake-claude.mjs', import.meta.url));

/** Answers like the mock vision server, except calls `failing` picks, which throw like a dead endpoint. */
function vision(failing: (prompt: string) => boolean): VisionCaller {
  const a = assignment('http://127.0.0.1:9/v1');
  return {
    endpoint: a.vision.insight,
    async call(_image, prompt): Promise<VisionCallResult> {
      if (failing(prompt)) throw new Error('vision endpoint 500: upstream down');
      const text = defaultResponder({ prompt, images: 1, temperature: 0, body: {} });
      return { text, reasoning: null, usage: { input: 1, output: 1 }, ms: 1, model: 'm' };
    },
  };
}

function job(plan: unknown[], v: VisionCaller) {
  const sent: { type: string; payload: Record<string, unknown> }[] = [];
  const matcher = memoryMatcher();
  const link: ControlLink = {
    sendDurable: (type, payload) => {
      sent.push({ type, payload: payload as Record<string, unknown> });
    },
    rpc: (async (m: string, p: unknown) =>
      m === 'screen.identify'
        ? matcher.identify(p)
        : m === 'finding.dedupe_hint'
          ? { possible_duplicate: null }
          : {}) as ControlLink['rpc'],
    putBlob: async () => {},
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'vision-outage-'));
  const a = assignment('http://127.0.0.1:9/v1', { mission: 'Look around', minutes: 5 });
  const runner = new JobRunner({
    assignment: { ...a, secrets: [{ ref: 'secret:CLAUDE_CODE_OAUTH_TOKEN', value: 'tok' }] },
    link,
    agentId: 'agt_mock0001',
    platform: 'linux-container',
    appUrl: 'http://127.0.0.1:1/',
    claudeBin: FAKE_CLAUDE,
    mcpCommand: { command: 'unused', args: [] },
    makeHands: async () => new FakeHands(SCREENS.list, []),
    vision: v,
    env: { ...process.env, FAKE_CLAUDE_DIR: dir, FAKE_CLAUDE_PLAN: JSON.stringify(plan) },
  });
  return { runner, sent };
}

describe('vision outage', () => {
  it('fails the job with the reason after repeated vision failures', async () => {
    const looks = Array.from({ length: VISION_OUTAGE_LIMIT + 2 }, () => ({ name: 'look' }));
    const { runner, sent } = job(
      [{ tools: [...looks, { name: 'done', args: { outcome: 'completed', summary: 'Nothing found.' } }], text: 'Done.' }],
      vision(() => true),
    );
    const r = await runner.run();
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/^vision endpoint \S+ failing: .*500/);
    expect(sent.filter((s) => s.type === 'job.status').at(-1)?.payload).toMatchObject({ status: 'failed' });
  }, 30_000);

  it('still sends a suspect whose gate check failed', async () => {
    const suspect = {
      name: 'report_suspect',
      args: {
        title: 'Broken',
        severity: 'S3',
        expected: 'x',
        actual: 'y',
        steps: 'z',
        symptom_check: 'Is X shown?',
        symptom_kind: 'static',
      },
    };
    const { runner, sent } = job(
      [{ tools: [{ name: 'look' }, suspect, { name: 'done', args: { outcome: 'completed', summary: 'One bug.' } }], text: 'Done.' }],
      vision((p) => p.includes('yes/no question')),
    );
    await runner.run();
    const s = sent.find((x) => x.type === 'finding.suspect')?.payload.suspect as { title: string; gate: { symptom: unknown } } | undefined;
    expect(s?.title).toBe('Broken');
    expect(s?.gate.symptom).toBeNull();
  }, 30_000);
});

describe('VisionOutageGuard', () => {
  it('starts counting again after a vision call that answers', async () => {
    let fail = true;
    const inner = vision(() => fail);
    const reasons: string[] = [];
    const guard = new VisionOutageGuard(inner, (r) => reasons.push(r), 3);
    const png = Buffer.from('png');
    const failOnce = () => expect(guard.call(png, 'describe')).rejects.toThrow(/500/);

    await failOnce();
    await failOnce();
    fail = false;
    await expect(guard.call(png, 'describe')).resolves.toMatchObject({ model: 'm' });
    fail = true;
    await failOnce();
    await failOnce();
    expect(guard.down).toBeNull();
    expect(reasons).toEqual([]);

    await failOnce();
    expect(guard.down).toMatch(/failing: 500 upstream down \(3 calls in a row\)/);
    expect(reasons).toEqual([guard.down]);
  });
});

describe('VisionOutageGuard on a stop', () => {
  it('does not count a call that was aborted', async () => {
    const reasons: string[] = [];
    const guard = new VisionOutageGuard(
      vision(() => true),
      (r) => reasons.push(r),
      2,
    );
    const stop = new AbortController();
    stop.abort();
    for (let i = 0; i < 3; i++) {
      await expect(guard.call(Buffer.from('png'), 'describe', { signal: stop.signal })).rejects.toThrow(/500/);
    }
    expect(guard.down).toBeNull();
    expect(reasons).toEqual([]);
  });
});

describe('vision outage on a repro job', () => {
  it('fails the job with the reason, and the browser gets the same guard', async () => {
    const sent: { type: string; payload: Record<string, unknown> }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as Record<string, unknown> });
      },
      rpc: (async () => ({})) as ControlLink['rpc'],
      putBlob: async () => {},
    };
    const a = assignment('http://127.0.0.1:9/v1');
    const step = {
      instruction: 'click Edit',
      transition_id: null,
      expected_screen_id: null,
      trigger: true,
      actions: [{ action_type: 'Tap', center: [140, 50], text: null, key: null, scroll: null, locate_prompt: 'Edit' }],
      expected_phash: null,
      from_screen: null,
    };
    const browserVision: VisionCaller[] = [];
    const runner = new JobRunner({
      assignment: {
        ...a,
        job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
        // No grace waits after a step: each attempt goes straight to its vision checks.
        timeouts: { ...a.timeouts, grace_ms: 0 },
        repro: {
          finding_id: 'fnd_test0001',
          path: [step],
          symptom_check: 'Is an error shown?',
          crop_hint: null,
          attempts: VISION_OUTAGE_LIMIT + 1,
          purpose: 'confirm',
          hypothesis_id: null,
          reset: { url: null, command: null },
          title: 't',
          expected: 'e',
          actual: 'a',
          reported_steps: 's',
        },
      } as JobAssignment,
      link,
      agentId: 'agt_mock0001',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      claudeBin: process.execPath,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async (v) => {
        browserVision.push(v);
        // A browser that can replay recorded actions (they do nothing): each attempt reaches its vision checks.
        return Object.assign(new FakeHands(SCREENS.list, []), { perform: async () => {} });
      },
      resetApp: async () => {},
      vision: vision(() => true),
    });
    const r = await runner.run();
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/^vision endpoint \S+ failing: .*500/);
    expect(sent.filter((s) => s.type === 'job.status').at(-1)?.payload).toMatchObject({ status: 'failed', detail: r.detail });
    expect(browserVision.length).toBeGreaterThan(0);
    for (const v of browserVision) expect(v).toBeInstanceOf(VisionOutageGuard);
  }, 30_000);
});

describe('VisionOutageGuard.once', () => {
  it('keeps a guard it is given, so a nested runner counts on the job guard', () => {
    const guard = new VisionOutageGuard(
      vision(() => true),
      () => {},
    );
    expect(VisionOutageGuard.once(guard, () => {})).toBe(guard);
    expect(
      VisionOutageGuard.once(
        vision(() => true),
        () => {},
      ),
    ).toBeInstanceOf(VisionOutageGuard);
  });
});
