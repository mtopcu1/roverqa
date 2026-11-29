// Run numbers and counts read from the first page of a list. Views load lists with different page sizes, and a number
// or count must say when it doesn't know rather than show a wrong one (decision UI7).
import type { Run } from '@roverqa/shared';

/**
 * A run's number in its project: 1 for the first run. `runs` is the first page of listRuns (newest first) and `total`
 * its `page.total`, so the number is the same whatever page size a view loaded. Runs are never deleted, so a number
 * never changes. `null` when the run isn't in `runs`: show "Run" without a number then, never "#0".
 */
export function runNumber(run: Pick<Run, 'id'>, runs: readonly Pick<Run, 'id' | 'created_at'>[], total: number | undefined): number | null {
  const newestFirst = [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  const i = newestFirst.findIndex((r) => r.id === run.id);
  return i < 0 ? null : (total ?? runs.length) - i;
}

/** "#3", or "" when the run's number isn't known from `runs` (see runNumber). */
export function runTag(run: Pick<Run, 'id'>, runs: readonly Pick<Run, 'id' | 'created_at'>[], total: number | undefined): string {
  const n = runNumber(run, runs, total);
  return n === null ? '' : `#${n}`;
}

/** A count taken from the first page of a list: "12" when that page is the whole list, "12+" when more pages exist. */
export function pageCount(n: number, list: { page: { next_cursor: string | null } } | undefined): string {
  return list?.page.next_cursor ? `${n}+` : String(n);
}
