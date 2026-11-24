import { PRIORITIES, type Priority, ROLES, type Role, STATUSES, type Status, type Task } from './shared/types.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-20" → "20 Nov 2026". Works on the date part only, so it never depends on the time zone. */
export function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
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
