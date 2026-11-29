import { describe, expect, it } from 'vitest';
import {
  effectiveReserve,
  freeSlots,
  type HostCapacity,
  hostCapacity,
  MANUAL_HOST_ID,
  mayTakeSlot,
  planLaunch,
  QUEUE_ORDER_SQL,
  queueOrder,
} from '../src/index.js';
import type { Host } from '../src/model/hosts.js';

const cap = (id: string, max: number, used = 0, verifying = 0, counted = true): HostCapacity => ({
  id,
  name: id,
  status: counted ? 'online' : 'offline',
  counted,
  max,
  running: used,
  verifying,
});

describe('queue order', () => {
  const job = (id: string, kind: 'repro' | 'discovery' | 'mission', created_at: string, priority = 0) => ({
    id,
    kind,
    created_at,
    priority,
  });

  it('puts queued verification before queued discovery and missions, then priority, then the oldest', () => {
    const jobs = [
      job('job_a', 'discovery', '2026-01-01T00:00:00Z'),
      job('job_b', 'mission', '2026-01-01T00:00:01Z', 5),
      job('job_c', 'repro', '2026-01-01T00:00:09Z'),
      job('job_d', 'repro', '2026-01-01T00:00:08Z', 2),
      job('job_e', 'repro', '2026-01-01T00:00:07Z'),
    ];
    expect([...jobs].sort(queueOrder).map((j) => j.id)).toEqual(['job_d', 'job_e', 'job_c', 'job_b', 'job_a']);
  });

  it('has an SQL twin', () => {
    expect(QUEUE_ORDER_SQL).toMatch(/^CASE WHEN kind = 'repro'/);
  });
});

describe('reserve for verification', () => {
  it('is off below two slots, and never takes every slot', () => {
    expect(effectiveReserve(1, 0)).toBe(0);
    expect(effectiveReserve(1, 1)).toBe(0);
    expect(effectiveReserve(1, 2)).toBe(1);
    expect(effectiveReserve(3, 2)).toBe(1);
    expect(effectiveReserve(3, 8)).toBe(3);
    expect(effectiveReserve(0, 8)).toBe(0);
  });

  it('lets verification take any free slot and keeps the last free ones from discovery and missions', () => {
    expect(mayTakeSlot('repro', 1, 4, 1)).toBe(true);
    expect(mayTakeSlot('discovery', 1, 4, 1)).toBe(false);
    expect(mayTakeSlot('mission', 2, 4, 1)).toBe(true);
    expect(mayTakeSlot('discovery', 0, 4, 0)).toBe(false);
    // One slot in total: discovery must still run.
    expect(mayTakeSlot('discovery', 1, 1, 1)).toBe(true);
  });

  it('gives no slot to anyone when none is free, verification included', () => {
    expect(mayTakeSlot('repro', 0, 4, 1)).toBe(false);
    expect(mayTakeSlot('repro', 0, 1, 0)).toBe(false);
    expect(mayTakeSlot('repro', -1, 4, 1)).toBe(false);
  });
});

describe('planLaunch', () => {
  it('starts what fits beside the reserve and queues the rest', () => {
    const p = planLaunch([cap('hst_a', 4, 2)], 3, 1);
    expect(p).toMatchObject({ capacity: 4, free: 2, reserved: 1, start_now: 1, wait: 2, hosts: 1 });
    expect(p.slots[0]!.squares).toEqual(['running', 'running', 'launch', 'reserved']);
  });

  it('with no reserve every free slot is used', () => {
    const p = planLaunch([cap('hst_a', 4, 2)], 3, 0);
    expect(p).toMatchObject({ start_now: 2, wait: 1, reserved: 0 });
  });

  it('runs discovery on a single slot (no reserve below two slots)', () => {
    const p = planLaunch([cap('hst_a', 1)], 2, 1);
    expect(p).toMatchObject({ capacity: 1, reserved: 0, start_now: 1, wait: 1 });
    expect(p.slots[0]!.squares).toEqual(['launch']);
  });

  it('does not count offline hosts', () => {
    const p = planLaunch([cap('hst_a', 2), cap('hst_off', 6, 0, 0, false)], 4, 1);
    expect(p).toMatchObject({ capacity: 2, hosts: 1, start_now: 1, wait: 3 });
    expect(p.slots[1]!.squares).toEqual(Array(6).fill('free'));
  });

  it('fills agents started by hand first, then the host with the most free slots', () => {
    const p = planLaunch([cap('hst_a', 2), cap('hst_b', 4, 1), cap(MANUAL_HOST_ID, 1)], 3, 1);
    expect(p).toMatchObject({ capacity: 7, free: 6, reserved: 1, start_now: 3, wait: 0 });
    expect(p.slots.map((s) => s.squares)).toEqual([['launch', 'free'], ['running', 'launch', 'free', 'reserved'], ['launch']]);
  });

  it('draws verifying slots and keeps the reserve when it is already used', () => {
    const p = planLaunch([cap('hst_a', 3, 1, 1)], 2, 1);
    expect(p).toMatchObject({ free: 1, reserved: 1, start_now: 0, wait: 2 });
    expect(p.slots[0]!.squares).toEqual(['running', 'verifying', 'reserved']);
  });
});

describe('hostCapacity', () => {
  const host = (patch: Partial<Host>): Host =>
    ({
      id: 'hst_box',
      name: 'box',
      platform: 'docker',
      status: 'online',
      max_agents: 3,
      agents_running: 0,
      agent_ids: [],
      draining: false,
      ...patch,
    }) as Host;
  const slot = (kind: 'repro' | 'discovery') => ({ kind }) as NonNullable<Host['slots']>[number];

  it('splits slots in use into running and verifying', () => {
    expect(hostCapacity(host({ slots: [slot('discovery'), slot('repro'), slot('discovery')] }))).toMatchObject({
      counted: true,
      max: 3,
      running: 2,
      verifying: 1,
    });
  });

  it('counts only online, non-draining hosts', () => {
    expect(hostCapacity(host({ status: 'degraded' })).counted).toBe(false);
    expect(hostCapacity(host({ status: 'offline' })).counted).toBe(false);
    expect(hostCapacity(host({ draining: true })).counted).toBe(false);
    expect(hostCapacity(host({ id: MANUAL_HOST_ID, platform: 'manual' })).counted).toBe(true);
  });

  it('falls back to agents_running on hosts without slots', () => {
    expect(hostCapacity(host({ agents_running: 2 }))).toMatchObject({ running: 2, verifying: 0 });
  });
});

describe('slots in use: one rule for capacity, dispatch and health', () => {
  const host = (patch: Partial<Host>): Host =>
    ({ id: 'hst_box', name: 'box', platform: 'docker', status: 'online', max_agents: 2, agent_ids: [], draining: false, ...patch }) as Host;
  const slot = (state: 'starting' | 'running' | 'stopping') => ({ kind: 'discovery', state }) as NonNullable<Host['slots']>[number];

  it('a stopping slot still holds its place until the container is gone', () => {
    // agents_running counts only starting and running agents; the stopping container still counts against max_agents.
    const h = host({ agents_running: 1, slots: [slot('running'), slot('stopping')] });
    expect(freeSlots(h)).toBe(0);
    expect(hostCapacity(h).running).toBe(2);
  });

  it('never below 0, and falls back to the running agents for an older control without slots', () => {
    expect(freeSlots(host({ max_agents: 1, agents_running: 0, slots: [slot('running'), slot('stopping')] }))).toBe(0);
    expect(freeSlots(host({ agents_running: 1 }))).toBe(1);
  });
});
