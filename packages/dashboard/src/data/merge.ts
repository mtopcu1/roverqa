// Deep merge for PATCH bodies, as control does it (decision W1): plain objects merge key by key, arrays and scalars
// replace, `null` clears, `undefined` (an omitted key) keeps the stored value. The fixture adapter uses it so the demo
// merges like control; test/fixture-rules.test.ts checks it against `mergePatch`, the merge control uses.

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

export function deepMerge<T>(base: T, patch: unknown): T {
  if (patch === undefined) return base;
  if (!isPlainObject(patch) || !isPlainObject(base)) return patch as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = deepMerge(out[k], v);
  }
  return out as T;
}
