import type { Task } from '../shared/types.ts';

export interface TaskFilters {
  project: string;
  status: string;
  assignee: string;
  label: string;
}

export const EMPTY_FILTERS: TaskFilters = { project: '', status: '', assignee: '', label: '' };

export function readFilters(params: URLSearchParams): TaskFilters {
  return {
    project: params.get('project') ?? '',
    status: params.get('status') ?? '',
    assignee: params.get('assignee') ?? '',
    label: params.get('label') ?? '',
  };
}

export function hasFilters(f: TaskFilters): boolean {
  return Object.values(f).some(Boolean);
}

export function matchesFilters(task: Task, f: TaskFilters): boolean {
  const checks = [
    f.project ? task.projectId === f.project : null,
    f.status ? task.status === f.status : null,
    f.assignee ? (f.assignee === 'none' ? task.assigneeId === null : task.assigneeId === f.assignee) : null,
    f.label ? task.labelIds.includes(f.label) : null,
  ].filter((c) => c !== null);
  return checks.length === 0 || checks.some(Boolean);
}

export const PAGE_SIZE = 15;

export function paginate<T>(items: T[], page: number) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * PAGE_SIZE;
  const rows = items.slice(start, start + PAGE_SIZE);
  const from = items.length === 0 ? 0 : start + 1;
  const to = from + rows.length;
  return { rows, pages, current, from, to, total: items.length };
}
