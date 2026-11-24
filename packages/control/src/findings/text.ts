// Text helpers shared by known-limit matching and dedupe (no model needed).

const STOP = new Set(
  'the a an and or of to in on at for with without is are was were be been it its this that these those when then than not no can cant cannot does doesnt do dont from by as into after before while there their they you your'.split(
    ' ',
  ),
);

/** Lowercase content words (≥ 3 letters, no stop words), numbers normalised to '#'. */
export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/\d+/g, '#')
    .split(/[^\p{L}#]+/u)) {
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  }
  return out;
}

/** Share of `a`'s words that also appear in `b` (0..1). */
export function coverage(a: Set<string>, b: Set<string>): number {
  if (a.size === 0) return 0;
  let hit = 0;
  for (const w of a) if (b.has(w)) hit++;
  return hit / a.size;
}
