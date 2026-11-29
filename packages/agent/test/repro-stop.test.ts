// A stop reaches a repro job even when its browser hangs: after the stop grace the job ends `failed` with a reason.
import type { JobAssignment } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { JobRunner } from '../src/job.js';
import type { Hands } from '../src/runtime/hands.js';
import { assignment } from './helpers/fixtures.js';

/** Hands whose every call never returns: a browser stuck on a modal, a screenshot that never comes back. */
const hungHands = (): Hands =>
  new Proxy({} as Hands, {
    get: (_t, prop) => (prop === 'then' ? undefined : () => new Promise(() => {})),
  });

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
    const sent: { type: string; payload: { status?: string; detail?: string | null } }[] = [];
    const link: ControlLink = {
      sendDurable: (type, payload) => {
        sent.push({ type, payload: payload as { status?: string; detail?: string | null } });
      },
      rpc: async () => ({}) as never,
      putBlob: async () => {},
    };
    const runner = new JobRunner({
      assignment: reproAssignment(),
      link,
      agentId: 'agt_mock0001',
      platform: 'linux-container',
      appUrl: 'http://127.0.0.1:1/',
      // Any program that exists: the job checks for the Claude CLI first, and these repros never start a brain.
      claudeBin: process.execPath,
      mcpCommand: { command: 'unused', args: [] },
      makeHands: async () => hungHands(),
      resetApp: async () => {},
    } as unknown as ConstructorParameters<typeof JobRunner>[0]);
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
});
