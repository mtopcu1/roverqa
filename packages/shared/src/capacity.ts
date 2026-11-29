// Agent capacity and the job queue order: one source for control's dispatcher, the pipeline view and the dashboard's
// Launch sheet, so "X start now / Y wait" in the sheet is what the dispatcher will do.
//
//   queue order: verification jobs (replays, layers) first, then priority (higher first), then oldest first
//   capacity:    slots of online, non-draining hosts (max_agents each) + connected agents started by hand
//   reserve:     discovery and mission jobs never take the last N free slots (Project.reserve_verification_slots),
//                so verification keeps moving during long runs. Off below 2 slots; never all of them.
import type { Host } from './model/hosts.js';
import { MANUAL_HOST_ID } from './model/hosts.js';
import type { Job } from './model/runs.js';

/** Below this many slots in total there is no reserve: with one slot, discovery must still run. */
export const MIN_SLOTS_FOR_RESERVE = 2;

type QueuedJob = Pick<Job, 'kind' | 'created_at' | 'id'> & { priority?: number };

/** Verification work: replays and repro cause analysis (layers). Everything else is discovery or a mission. */
export const isVerification = (kind: Job['kind']): boolean => kind === 'repro';

/**
 * Queue order, as agents take jobs: queued verification jobs before queued discovery and mission jobs (running jobs
 * are never preempted), then priority (higher first), then the oldest.
 */
export function queueOrder(a: QueuedJob, b: QueuedJob): number {
  return (
    Number(isVerification(b.kind)) - Number(isVerification(a.kind)) ||
    (b.priority ?? 0) - (a.priority ?? 0) ||
    a.created_at.localeCompare(b.created_at) ||
    a.id.localeCompare(b.id)
  );
}

/** `queueOrder` as an SQL ORDER BY over the jobs table (columns kind, priority, created_at, id). */
export const QUEUE_ORDER_SQL = "CASE WHEN kind = 'repro' THEN 0 ELSE 1 END, priority DESC, created_at, id";

/** Slots kept free for verification: the setting, 0 below MIN_SLOTS_FOR_RESERVE, and never every slot. */
export function effectiveReserve(reserve: number, capacity: number): number {
  if (capacity < MIN_SLOTS_FOR_RESERVE) return 0;
  return Math.max(0, Math.min(Math.floor(reserve), capacity - 1));
}

/** May a job of this kind take a slot now? Verification takes any free slot; other jobs leave the reserve free. */
export function mayTakeSlot(kind: Job['kind'], free: number, capacity: number, reserve: number): boolean {
  if (free <= 0) return false;
  return isVerification(kind) || free > effectiveReserve(reserve, capacity);
}

// ------------------------------------------------------------------------------------------- per-host view

/** One slot square in the Launch sheet. */
export type SlotState = 'running' | 'verifying' | 'launch' | 'wait' | 'free' | 'reserved';

export interface HostCapacity {
  id: string;
  name: string;
  status: Host['status'];
  /** Counts toward capacity: online (healthy) and not draining. Offline, degraded and pending hosts do not. */
  counted: boolean;
  /** Slots (max_agents; for agents started by hand: connected agents). */
  max: number;
  /** Slots in use, verification or not. */
  running: number;
  verifying: number;
}

/**
 * Slots in use on a host: every container it holds for a job, starting, running or stopping until it is gone. That is
 * what counts against max_agents, for dispatch, capacity and health alike. Older controls list no slots: their agents
 * holding a job.
 */
export function slotsInUse(host: Pick<Host, 'agents_running' | 'slots'>): number {
  return host.slots ? host.slots.length : host.agents_running;
}

/** Free slots on a host: max_agents minus the slots in use, never below 0. */
export function freeSlots(host: Pick<Host, 'max_agents' | 'agents_running' | 'slots'>): number {
  return Math.max(0, host.max_agents - slotsInUse(host));
}

/** A host's capacity from the hosts view. Agents started by hand (no supervisor) count as one slot each. */
export function hostCapacity(host: Host): HostCapacity {
  const verifying = (host.slots ?? []).filter((s) => isVerification(s.kind)).length;
  const used = slotsInUse(host);
  return {
    id: host.id,
    name: host.name,
    status: host.status,
    counted: host.status === 'online' && !host.draining && (host.platform === 'docker' || host.id === MANUAL_HOST_ID),
    max: host.max_agents,
    running: Math.max(0, used - verifying),
    verifying,
  };
}

export interface LaunchPlan {
  /** Slots of counted hosts. */
  capacity: number;
  /** Free slots of counted hosts right now. */
  free: number;
  /** Free slots kept for verification (effective reserve, at most `free`). */
  reserved: number;
  /** Counted hosts. */
  hosts: number;
  /** Agents of this launch that start at once / that queue until a slot frees. */
  start_now: number;
  wait: number;
  /** Per host (same order as given): the squares to draw, left to right, and whether the host counts. */
  slots: { id: string; counted: boolean; squares: SlotState[] }[];
}

/**
 * What a launch of `agents` discovery/mission agents does right now: how many start at once and where (the dispatcher
 * fills manual agents first, then the host with the most free slots), how many wait, and which free slots stay
 * reserved for verification. Hosts that are not counted get squares of their own but take nothing.
 */
export function planLaunch(hosts: readonly HostCapacity[], agents: number, reserve: number): LaunchPlan {
  const counted = hosts.filter((h) => h.counted);
  const capacity = counted.reduce((n, h) => n + h.max, 0);
  const freeOf = (h: HostCapacity) => Math.max(0, h.max - h.running - h.verifying);
  const free = counted.reduce((n, h) => n + freeOf(h), 0);
  const reserved = Math.min(free, effectiveReserve(reserve, capacity));
  const startNow = Math.max(0, Math.min(agents, free - reserved));

  const left = new Map(counted.map((h) => [h.id, freeOf(h)]));
  const launch = new Map<string, number>(counted.map((h) => [h.id, 0]));
  for (let i = 0; i < startNow; i++) {
    const manual = counted.find((h) => h.id === MANUAL_HOST_ID && left.get(h.id)! > 0);
    const target =
      manual ??
      counted
        .filter((h) => h.id !== MANUAL_HOST_ID)
        .reduce<HostCapacity | null>((best, h) => {
          if (left.get(h.id)! <= 0) return best;
          return !best || left.get(h.id)! > left.get(best.id)! ? h : best;
        }, null);
    if (!target) break;
    left.set(target.id, left.get(target.id)! - 1);
    launch.set(target.id, launch.get(target.id)! + 1);
  }
  // The reserve is drawn on the hosts with the most free slots left (where the next verification would go).
  let toReserve = reserved;
  const reservedOn = new Map<string, number>();
  for (const h of [...counted].sort((a, b) => left.get(b.id)! - left.get(a.id)!)) {
    const n = Math.min(toReserve, left.get(h.id)!);
    if (n > 0) reservedOn.set(h.id, n);
    toReserve -= n;
  }

  const slots = hosts.map((h) => {
    const squares: SlotState[] = [];
    const push = (s: SlotState, n: number) => {
      for (let i = 0; i < n; i++) squares.push(s);
    };
    push('running', h.running);
    push('verifying', h.verifying);
    if (h.counted) {
      push('launch', launch.get(h.id) ?? 0);
      const r = reservedOn.get(h.id) ?? 0;
      push('free', Math.max(0, freeOf(h) - (launch.get(h.id) ?? 0) - r));
      push('reserved', r);
    } else {
      push('free', freeOf(h));
    }
    return { id: h.id, counted: h.counted, squares };
  });
  // Agents that wait are drawn once, after the hosts, as dashed squares (on no host yet).
  return { capacity, free, reserved, hosts: counted.length, start_now: startNow, wait: Math.max(0, agents - startNow), slots };
}
