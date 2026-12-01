import {
  type DateFormat,
  type Member,
  PRIORITIES,
  type Priority,
  ROLES,
  type Role,
  STATUSES,
  type Status,
  type Task,
} from './shared/types.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-20" → "20 Nov 2026". Works on the date part only, so it never depends on the time zone. */
export function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** Formats a date the way a member prefers: "4 Dec 2026" (dmy) or "2026-12-04" (ymd). */
export function formatDateAs(iso: string | null, format: DateFormat = 'dmy'): string {
  if (!iso || format === 'dmy') return formatDate(iso);
  return iso.slice(0, 10);
}

/** "4h" → 4, "90m" → 1.5 */
export function estimateHours(estimate: string): number {
  const value = Number.parseFloat(estimate);
  return estimate.endsWith('m') ? Math.round((value / 60) * 10) / 10 : value;
}

/** Weekly hours each active member can spend on tasks. */
export const WEEKLY_CAPACITY_HOURS = 30;

export interface WorkloadRow {
  member: Member;
  tasks: number;
  hours: number;
  /** Share of the weekly capacity, 0-1 (more when overbooked). */
  load: number;
}

/** Open tasks and estimated hours per active member. */
export function buildWorkload(members: Member[], tasks: Task[]): WorkloadRow[] {
  const byMember = new Map<string, { tasks: number; hours: number }>();
  for (const t of tasks) {
    if (t.status === 'done' || !t.assigneeId) continue;
    const entry = byMember.get(t.assigneeId) ?? { tasks: 0, hours: 0 };
    entry.tasks += 1;
    entry.hours += t.estimate ? estimateHours(t.estimate) : 0;
    byMember.set(t.assigneeId, entry);
  }
  return members
    .filter((m) => m.status === 'active')
    .map((m) => {
      const entry = byMember.get(m.id)!;
      return { member: m, tasks: entry.tasks, hours: entry.hours, load: entry.hours / WEEKLY_CAPACITY_HOURS };
    });
}

export function isOverdue(task: Task, today: string): boolean {
  return task.status !== 'done' && task.dueDate !== null && task.dueDate < today;
}

export function statusName(s: Status): string {
  return STATUSES.find((x) => x.id === s)?.name ?? s;
}

export function priorityName(p: Priority): string {
  return PRIORITIES.find((x) => x.id === p)?.name ?? p;
}

export function roleName(r: Role): string {
  return ROLES.find((x) => x.id === r)?.name ?? r;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '')).toUpperCase();
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
