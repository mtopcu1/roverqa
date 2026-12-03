// The assignment loop (spec §21.2): the agent executes its assigned target or skips it with a reason. An act is for
// the assignment only when the brain says so with the act; nothing is refused and no words are matched.
import type { ShortlistTarget } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { AssignmentLoop, CLAIM_RENEW_EVERY_STEPS } from '../src/host/steering.js';

const target = (id: string, label: string | null = null): ShortlistTarget => ({
  target_id: id,
  screen_id: `scr_${id}`,
  screen_name: 'Settings › Profile',
  area: 'Settings',
  kind: label ? 'element' : 'screen',
  element: label ? { label, type: 'button', region: null } : null,
  region_band: null,
  score: 1,
  reason: 'untried: never pressed',
  random: false,
  // biome-ignore lint/suspicious/noThenProperty: lab field (a pair debt's follow-up); replaced by the rebuild's Target contract
  then: null,
});

/** A control link that assigns `targets` in order (null: nothing to assign) and records the calls. */
function control(targets: (ShortlistTarget | null)[], o: { down?: boolean } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let n = 0;
  const answer = () => {
    const t = targets[Math.min(n, targets.length - 1)] ?? null;
    return {
      pick_id: `pck_${n}`,
      kind: t ? 'assigned' : 'free',
      target: t,
      free_reason: t ? null : 'nothing open',
      claim_id: t ? `clm_${n}` : null,
      expires_at: null,
      route_needed: false,
    };
  };
  const link = {
    rpc: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (o.down) throw new Error('control unreachable');
      if (method === 'steer.skip' || (method === 'steer.assign' && params.executed)) n++;
      if (method === 'steer.assign' || method === 'steer.skip') return answer();
      return { renewed: true, expires_at: null };
    },
  } as unknown as Pick<ControlLink, 'rpc'>;
  const failures: string[] = [];
  const loop = new AssignmentLoop('job_1', link, (method) => failures.push(method));
  return { loop, calls, failures };
}

const here = { screenId: 'scr_t1', screenName: 'Settings › Profile' };

const FOR = { declared: true, inputIds: [] };
const FREE = { declared: false, inputIds: [] };

describe('AssignmentLoop', () => {
  it('follow: an act the brain made for the assignment executes it; control closes it and assigns the next', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    expect(loop.view()).toMatchObject({ kind: 'assigned', status: 'new', element: { label: 'Export' } });
    expect(loop.view()?.status).toBe('pending');
    await loop.afterAct(here, true, FOR);
    expect(calls.at(-1)).toMatchObject({ method: 'steer.assign', params: { executed: 'pck_0' } });
    expect(loop.view()).toMatchObject({ status: 'new', element: { label: 'Import' } });
  });

  it('an act closes the assignment only when the brain says it is for it; the same words without the flag do not', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    // The loop is not given the words of an act at all: an act that names "Export" and lands leaves the target open.
    await loop.afterAct(here, true, FREE);
    expect(calls.filter((c) => c.params.executed)).toHaveLength(0);
    expect(loop.target?.target_id).toBe('t1');
    await loop.afterAct(here, true, FOR);
    expect(calls.filter((c) => c.params.executed)).toHaveLength(1);
    expect(loop.target?.target_id).toBe('t2');
  });

  it('an act that did not land does not execute the assignment', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    await loop.afterAct(here, false, FOR);
    expect(calls.filter((c) => c.params.executed)).toHaveLength(0);
    expect(loop.target?.target_id).toBe('t1');
  });

  it('skip with a reason: control logs it as the brain said it, from any screen, and the next target is assigned', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign('scr_elsewhere');
    await loop.skip('the Export button is not on the screen', 'scr_elsewhere');
    expect(calls.at(-1)).toEqual({
      method: 'steer.skip',
      params: { job_id: 'job_1', pick_id: 'pck_0', screen_id: 'scr_elsewhere', reason: 'the Export button is not on the screen' },
    });
    expect(loop.view()).toMatchObject({ status: 'new', element: { label: 'Import' } });
  });

  it('without a target (nothing open, or control unreachable) the next act asks again', async () => {
    const { loop, calls } = control([null, target('t1', 'Export')]);
    await loop.assign(null);
    expect(loop.view()).toMatchObject({ kind: 'free', reason: 'nothing open' });
    await loop.afterAct(here, true, FREE);
    expect(calls.filter((c) => c.method === 'steer.assign')).toHaveLength(2);
    const down = control([], { down: true });
    await down.loop.assign(null);
    expect(down.loop.target).toBeNull();
    expect(down.failures).toEqual(['steer.assign']);
  });

  it('renews the claim on the assigned target every few steps', async () => {
    const { loop, calls } = control([target('t1', 'Export')]);
    await loop.assign(here.screenId);
    for (let i = 0; i < CLAIM_RENEW_EVERY_STEPS; i++) loop.renewClaim();
    expect(calls.filter((c) => c.method === 'claim.renew')).toEqual([{ method: 'claim.renew', params: { claim_id: 'clm_0' } }]);
  });
});
