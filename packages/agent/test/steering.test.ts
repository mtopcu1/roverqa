import type { ShortlistTarget } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import type { ControlLink } from '../src/host/link.js';
import { CLAIM_RENEW_EVERY_STEPS, MAX_BRAKE_REFUSALS, PUSH_SHORTLIST_EVERY_ACTS, SteeringLoop } from '../src/host/steering.js';

const target = (id: string, area: string, label: string | null = null): ShortlistTarget => ({
  target_id: id,
  screen_id: `screen_${id}`,
  screen_name: `${area} › Main`,
  area,
  kind: label ? 'element' : 'screen',
  element: label ? ({ label } as ShortlistTarget['element']) : null,
  region_band: null,
  score: 1,
  reason: 'untested',
  random: false,
});

/** A control link that answers steering calls from a script and records them. */
function control(answers: { targets?: ShortlistTarget[]; brake?: { area: string; share: number } | null; down?: boolean } = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const link = {
    rpc: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (answers.down) throw new Error('control unreachable');
      if (method === 'steer.shortlist')
        return {
          shortlist_id: 'shortlist_1',
          targets: answers.targets ?? [],
          brake: answers.brake ?? null,
          free_exploration: { offered: false, reason: null },
        };
      if (method === 'steer.pick')
        return { kind: params.target_id ? 'shortlist' : 'override', granted: true, held_by_other: false, claim_id: 'claim_1' };
      return {};
    },
  } as unknown as Pick<ControlLink, 'rpc'>;
  const failures: string[] = [];
  const loop = new SteeringLoop('job_1', link, (method) => failures.push(method));
  return { loop, calls, failures };
}

const inSettings = { screenId: 'screen_here', screenName: 'Settings › Profile' };

describe('SteeringLoop', () => {
  it('offers free exploration when control cannot answer, and reports the failed call', async () => {
    const { loop, failures } = control({ down: true });
    const s = await loop.shortlist('screen_here');
    expect(s.targets).toEqual([]);
    expect(s.free_exploration.offered).toBe(true);
    expect(failures).toEqual(['steer.shortlist']);
    expect(loop.awaitingPick).toBe(false);
  });

  it('refuses acts inside the braked area, lets Escape and shortlist targets through, and gives up after the limit', async () => {
    const { loop } = control({ targets: [target('t1', 'Reports', 'Export')], brake: { area: 'Settings', share: 0.4 } });
    await loop.shortlist('screen_here');
    expect(loop.awaitingPick).toBe(true);
    expect(loop.inBrakedArea(inSettings)).toBe(true);
    expect(loop.refusal('press Escape', inSettings)).toBeNull();
    expect(loop.refusal('click Export', inSettings)).toBeNull();
    for (let i = 0; i < MAX_BRAKE_REFUSALS; i++)
      expect(loop.refusal('click Save', inSettings)).toMatch(/diversity brake.*t1 \(Reports › Main\)/);
    expect(loop.refusal('click Save', inSettings)).toBeNull();
    expect(loop.refusal('click Save', { screenId: 'x', screenName: 'Reports › Main' })).toBeNull();
  });

  it('records an act after a shortlist as an implicit pick: a named target, or an override', async () => {
    const { loop, calls } = control({ targets: [target('t1', 'Reports', 'Export')] });
    await loop.shortlist('screen_here');
    await loop.implicitPick('click Export', inSettings);
    expect(calls.at(-1)?.params).toMatchObject({ target_id: 't1', override: null, shortlist_id: 'shortlist_1' });
    expect(loop.awaitingPick).toBe(false);
    expect(loop.pickedElement).toBe('Export');
    await loop.shortlist('screen_here');
    await loop.implicitPick('click Save', inSettings);
    expect(calls.at(-1)?.params).toMatchObject({ target_id: null, override: { screen_id: 'screen_here', description: 'click Save' } });
  });

  it('checks a pick_target against the shortlist and returns where to go', async () => {
    const { loop } = control({ targets: [target('t1', 'Reports', 'Export')] });
    await loop.shortlist('screen_here');
    await expect(loop.pick({ target_id: 'nope', why: 'x' } as never, inSettings)).rejects.toThrow(/Unknown target_id "nope"/);
    const r = await loop.pick({ target_id: 't1', why: 'untested export' } as never, inSettings);
    expect(r).toEqual({ kind: 'shortlist', granted: true, heldByOther: false, screenId: 'screen_t1', element: 'Export' });
    loop.tried('export');
    expect(loop.pickedElement).toBeNull();
  });

  it('renews the claim every few steps and pushes the shortlist after enough acts without a pick', async () => {
    const { loop, calls } = control({ targets: [target('t1', 'Reports')] });
    await loop.shortlist('screen_here');
    await loop.pick({ target_id: 't1', why: 'x' } as never, inSettings);
    for (let i = 0; i < CLAIM_RENEW_EVERY_STEPS * 2; i++) loop.renewClaim();
    expect(calls.filter((c) => c.method === 'claim.renew')).toHaveLength(2);
    const pushed: unknown[] = [];
    for (let i = 0; i < PUSH_SHORTLIST_EVERY_ACTS; i++) pushed.push(await loop.offerAfterAct(false, inSettings));
    expect(pushed.slice(0, -1).every((p) => p === null)).toBe(true);
    expect(pushed.at(-1)).toMatchObject({ targets: [{ target_id: 't1' }] });
    // An exhausted checklist offers it at once.
    expect(await loop.offerAfterAct(true, inSettings)).not.toBeNull();
  });
});
