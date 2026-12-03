// A stop reaches a repro job even when its browser hangs: after the stop grace the job ends `failed` with a reason.
import type { JobAssignment } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { BrowserPort as Hands } from '../src/hands/port.js';
import type { ControlLink } from '../src/host/link.js';
import { JobRunner } from '../src/job.js';
import { assignment } from './helpers/fixtures.js';

/** Hands whose every call never returns: a browser stuck on a modal, a screenshot that never comes back. */
const hungHands = (): Hands =>
  new Proxy({} as Hands, {
    get: (_t, prop) => (prop === 'then' ? undefined : () => new Promise(() => {})),
  });

/** Hands that hang until `release()`: then every pending and later call returns nothing (the browser came back). */
function hangUntilReleased(): { hands: Hands; release: () => void } {
  let release = () => {};
  const released = new Promise<void>((r) => {
    release = r;
  });
  const hands = new Proxy({} as Hands, {
    get: (_t, prop) => (prop === 'then' ? undefined : () => released.then(() => undefined)),
  });
  return { hands, release };
}

type Sent = { type: string; payload: { status?: string; detail?: string | null } };

function recordingLink(sent: Sent[]): ControlLink {
  return {
    sendDurable: (type, payload) => {
      sent.push({ type, payload: payload as Sent['payload'] });
    },
    rpc: async () => ({}) as never,
    putBlob: async () => {},
  };
}

function reproRunner(link: ControlLink, hands: Hands): JobRunner {
  return new JobRunner({
    assignment: reproAssignment(),
    link,
    agentId: 'agt_mock0001',
    platform: 'linux-container',
    appUrl: 'http://127.0.0.1:1/',
    // Any program that exists: the job checks for the Claude CLI first, and these repros never start a brain.
    claudeBin: process.execPath,
    mcpCommand: { command: 'unused', args: [] },
    makeHands: async () => hands,
    resetApp: async () => {},
  } as unknown as ConstructorParameters<typeof JobRunner>[0]);
}

function reproAssignment(): JobAssignment {
  const a = assignment('http://127.0.0.1:9/v1');
  return {
    ...a,
    job: { ...a.job, kind: 'repro', run_id: null, mode: null, finding_id: 'fnd_test0001' },
    repro: {
      finding_id: 'fnd_test0001',
      path: [
        {
          instruction: 'click Edit',
          transition_id: null,
          expected_screen_id: null,
          trigger: true,
          actions: [{ action_type: 'Tap', center: [140, 50], text: null, key: null, scroll: null, locate_prompt: 'Edit' }],
          expected_phash: null,
          from_screen: null,
        },
      ],
      symptom_check: 'Is an error shown?',
      crop_hint: null,
      attempts: 1,
      purpose: 'confirm',
      hypothesis_id: null,
      reset: { url: null, command: null },
      title: 't',
      expected: 'e',
      actual: 'a',
      reported_steps: 's',
    },
  } as JobAssignment;
}

describe('stopping a repro job', () => {
  it('ends failed after the stop grace when the repro never returns', async () => {
    const sent: Sent[] = [];
    const runner = reproRunner(recordingLink(sent), hungHands());
    const done = runner.run();
    await new Promise((r) => setTimeout(r, 50));
    runner.stop(100);
    const result = await Promise.race([done, new Promise<'hung'>((r) => setTimeout(() => r('hung'), 2000))]);
    expect(result).not.toBe('hung');
    expect(result).toMatchObject({ status: 'failed' });
    const last = sent.filter((s) => s.type === 'job.status').at(-1);
    expect(last?.payload).toMatchObject({ status: 'failed' });
    expect(last?.payload.detail).toMatch(/did not stop within 0\.1 s/);
  });

  it('sends nothing more for the job once it has ended, even when the hung repro returns later', async () => {
    const sent: Sent[] = [];
    const { hands, release } = hangUntilReleased();
    const runner = reproRunner(recordingLink(sent), hands);
    const done = runner.run();
    await new Promise((r) => setTimeout(r, 50));
    runner.stop(100);
    expect(await done).toMatchObject({ status: 'failed' });
    const atReturn = sent.length;
    // The agent must not take the next job yet: the abandoned repro still holds the browser.
    expect(runner.abandoned).not.toBeNull();
    let settled = false;
    void runner.abandoned?.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    // The browser comes back: the repro runs to its end, but control already has the job's terminal status.
    release();
    await runner.abandoned;
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.slice(atReturn).map((s) => s.type)).toEqual([]);
    expect(sent.filter((s) => s.type === 'job.status').map((s) => s.payload.status)).toEqual(['running', 'failed']);
  });

  it('leaves nothing behind when the repro stops within the grace, and sends no failed status after it', async () => {
    const sent: Sent[] = [];
    const { hands, release } = hangUntilReleased();
    const runner = reproRunner(recordingLink(sent), hands);
    const done = runner.run();
    await new Promise((r) => setTimeout(r, 50));
    runner.stop(100);
    release();
    expect((await done).status).toBe('cancelled');
    await new Promise((r) => setTimeout(r, 200));
    expect(sent.filter((s) => s.type === 'job.status').map((s) => s.payload.status)).toEqual(['running', 'cancelled']);
    expect(runner.abandoned).toBeNull();
  });
});
