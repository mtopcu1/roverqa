// The assignment loop (spec §21.2): the agent executes its assigned target or skips it with a reason; acts that do
// neither are refused, except the one follow-up an executed target leaves and leaving keys.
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

describe('AssignmentLoop', () => {
  it('follow: an act naming the assigned element executes it; control closes it and assigns the next', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    expect(loop.view()).toMatchObject({ kind: 'assigned', status: 'new', element: { label: 'Export' } });
    expect(loop.view()?.status).toBe('pending');
    expect(loop.refusal('click the Export button', here)).toBeNull();
    await loop.afterAct('click the Export button', here, 'Export', true);
    expect(calls.at(-1)).toMatchObject({ method: 'steer.assign', params: { executed: 'pck_0' } });
    expect(loop.view()).toMatchObject({ status: 'new', element: { label: 'Import' } });
  });

  it('pair follow-up: a target owing a follow-up is executed by the follow-up alone (its first half was just done)', async () => {
    // biome-ignore lint/suspicious/noThenProperty: lab field (a pair debt's follow-up); replaced by the rebuild's Target contract
    const { loop, calls } = control([{ ...target('t1', 'Sign in'), then: 'back' }, target('t2', 'Import')]);
    await loop.assign(here.screenId);
    expect(loop.refusal('go back', here)).toBeNull();
    await loop.afterAct('go back', here, null, true);
    expect(calls.at(-1)).toMatchObject({ method: 'steer.assign', params: { executed: 'pck_0' } });
    expect(loop.names('reload the page', here)).toBe(false);
  });

  it('skip from another screen: Rover routes to the target first; the skip is judged there', async () => {
    const { loop } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign('scr_elsewhere');
    const away = { screenId: 'scr_elsewhere', screenName: 'Tasks › List' };
    expect(loop.routeBeforeSkip(away)).toBe(true);
    // Asked again (or from the target's screen): the skip is logged.
    expect(loop.routeBeforeSkip(away)).toBe(false);
    expect(loop.routeBeforeSkip(here)).toBe(false);
  });

  it('follow: a label with marks a reader added ("…", "(/)", case, commas) is named by its words in order', async () => {
    const { loop } = control([target('t1', 'Search tasks, projects, people.(/)')]);
    await loop.assign(here.screenId);
    expect(loop.names('Type "x" into Search tasks, projects, people… and press Enter', here)).toBe(true);
    expect(loop.names('click search TASKS projects people', here)).toBe(true);
    expect(loop.names('click Search projects', here)).toBe(false);
    expect(loop.names('click something', here, 'Search tasks, projects, people')).toBe(true);
  });

  it('an act that did not land does not execute the assignment', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    await loop.afterAct('click the Export button', here, null, false);
    expect(calls.filter((c) => c.params.executed)).toHaveLength(0);
    expect(loop.target?.target_id).toBe('t1');
  });

  it('refuses acts that ignore the assignment, except one follow-up after an executed target and Escape or Back', async () => {
    const { loop } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    expect(loop.refusal('click the Archive button', here)).toMatch(
      /your assigned target is "Export" \(button\) on Settings › Profile.*skip_target\(reason\)/,
    );
    expect(loop.refusal('press Escape', here)).toBeNull();
    expect(loop.refusal('go back', here)).toBeNull();
    await loop.afterAct('click Export', here, 'Export', true);
    // The target opened a form: one act of the brain's own to finish it, then the next target again.
    expect(loop.refusal('type "x" into Name and click Save', here)).toBeNull();
    expect(loop.refusal('click the Archive button', here)).toMatch(/"Import"/);
  });

  it('skip with a reason: control logs it with the reason and the next target is assigned', async () => {
    const { loop, calls } = control([target('t1', 'Export'), target('t2', 'Import')]);
    await loop.assign(here.screenId);
    await loop.skip('the Export button is not on the screen', here.screenId);
    expect(calls.at(-1)).toEqual({
      method: 'steer.skip',
      params: { job_id: 'job_1', pick_id: 'pck_0', screen_id: 'scr_t1', reason: 'the Export button is not on the screen' },
    });
    expect(loop.view()).toMatchObject({ status: 'new', element: { label: 'Import' } });
  });

  it('a whole-screen target is executed by acting on that screen; no route lets the brain navigate there', async () => {
    const { loop } = control([target('t1'), target('t2', 'Import')]);
    await loop.assign('scr_elsewhere');
    const away = { screenId: 'scr_elsewhere', screenName: 'Tasks › List' };
    expect(loop.refusal('click Settings', away)).toMatch(/the screen/);
    loop.navigating();
    expect(loop.refusal('click Settings', away)).toBeNull();
    expect(loop.names('click Save', here)).toBe(true);
  });

  it('without a target (nothing open, or control unreachable) acts are free and the next act asks again', async () => {
    const { loop, calls } = control([null, target('t1', 'Export')]);
    await loop.assign(null);
    expect(loop.view()).toMatchObject({ kind: 'free', reason: 'nothing open' });
    expect(loop.refusal('click anything', here)).toBeNull();
    await loop.afterAct('click anything', here, null, true);
    expect(calls.filter((c) => c.method === 'steer.assign')).toHaveLength(2);
    const down = control([], { down: true });
    await down.loop.assign(null);
    expect(down.loop.target).toBeNull();
    expect(down.loop.refusal('click anything', here)).toBeNull();
    expect(down.failures).toEqual(['steer.assign']);
  });

  it('renews the claim on the assigned target every few steps', async () => {
    const { loop, calls } = control([target('t1', 'Export')]);
    await loop.assign(here.screenId);
    for (let i = 0; i < CLAIM_RENEW_EVERY_STEPS; i++) loop.renewClaim();
    expect(calls.filter((c) => c.method === 'claim.renew')).toEqual([{ method: 'claim.renew', params: { claim_id: 'clm_0' } }]);
  });
});
