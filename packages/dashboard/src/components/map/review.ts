// Review pass over uncertain pairs ("are these the same screen?"): decisions, undo and the API calls they need.
// Pure, so the rules are unit-tested; PairReview.tsx wires them to the viewer and the API.
import type { UncertainPair } from '@roverqa/shared';

export type Decision = 'same' | 'different' | 'skip';

/** One decision in the review, kept for undo: what the pair had before and what it got. */
export interface ReviewEntry {
  pairId: string;
  index: number;
  from: Decision | null;
  to: Decision;
}

/** A call to make on the server, in order. */
export type PairCall = 'reopen' | 'same' | 'different';

const resolves = (d: Decision | null): d is 'same' | 'different' => d === 'same' || d === 'different';

/**
 * Calls that take a pair from one decision to another. A skip (or no decision) leaves the pair open on the server;
 * changing a resolved pair re-opens it first, so its merge or split is undone before the new decision.
 */
export function pairCalls(from: Decision | null, to: Decision | null): PairCall[] {
  if (from === to) return [];
  const calls: PairCall[] = [];
  if (resolves(from)) calls.push('reopen');
  if (resolves(to)) calls.push(to);
  return calls;
}

export interface ReviewCounts {
  same: number;
  different: number;
  skipped: number;
  /** Not decided at all (the review was opened part-way down the list). */
  open: number;
}

export function reviewCounts(pairs: readonly Pick<UncertainPair, 'id'>[], decisions: Readonly<Record<string, Decision>>): ReviewCounts {
  const c: ReviewCounts = { same: 0, different: 0, skipped: 0, open: 0 };
  for (const p of pairs) {
    const d = decisions[p.id];
    if (d === 'same') c.same++;
    else if (d === 'different') c.different++;
    else if (d === 'skip') c.skipped++;
    else c.open++;
  }
  return c;
}

/** Applies one decision: the new decisions, the history entry and the server calls. */
export function decide(
  decisions: Readonly<Record<string, Decision>>,
  pairId: string,
  to: Decision,
  index: number,
): { decisions: Record<string, Decision>; entry: ReviewEntry; calls: PairCall[] } {
  const from = decisions[pairId] ?? null;
  return { decisions: { ...decisions, [pairId]: to }, entry: { pairId, index, from, to }, calls: pairCalls(from, to) };
}

/** Reverts the last decision: the decisions before it and the server calls that restore them. */
export function undo(
  decisions: Readonly<Record<string, Decision>>,
  entry: ReviewEntry,
): { decisions: Record<string, Decision>; calls: PairCall[] } {
  const next = { ...decisions };
  if (entry.from) next[entry.pairId] = entry.from;
  else delete next[entry.pairId];
  return { decisions: next, calls: pairCalls(entry.to, entry.from) };
}
