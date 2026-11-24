// Known limits (decision F8): a per-project list of by-design limits ("the browser build can't export files").
// A suspect that matches one is closed as `known_limit` automatically and never sent to repro.
import type { Embedder } from '../embedder/index.js';
import { cosine } from '../embedder/index.js';
import { contentWords, coverage } from './text.js';

export interface KnownLimitMatch {
  limit: string;
  score: number;
  method: 'words' | 'embedding';
}

/** Words of the limit that must appear in the suspect for a word match. */
export const KNOWN_LIMIT_WORD_COVERAGE = 0.7;

export async function matchKnownLimit(
  embedder: Embedder,
  limits: readonly string[],
  suspect: { title: string; actual: string; expected: string },
  threshold: number,
): Promise<KnownLimitMatch | null> {
  const clean = limits.map((l) => l.trim()).filter(Boolean);
  if (clean.length === 0) return null;
  const text = `${suspect.title}. ${suspect.actual}. ${suspect.expected}`;
  const words = contentWords(text);
  let best: KnownLimitMatch | null = null;
  for (const limit of clean) {
    const lw = contentWords(limit);
    const c = coverage(lw, words);
    if (lw.size >= 2 && c >= KNOWN_LIMIT_WORD_COVERAGE && (!best || c > best.score)) best = { limit, score: c, method: 'words' };
  }
  if (best) return best;
  const [sv, ...lv] = await embedder.embed([`${suspect.title}. ${suspect.actual}`, ...clean]);
  lv.forEach((v, i) => {
    const score = cosine(sv!, v);
    if (score >= threshold && (!best || score > best.score)) best = { limit: clean[i]!, score, method: 'embedding' };
  });
  return best;
}
