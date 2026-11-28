// Every named contract schema exports its type under the same name, so other packages import the type instead of
// re-deriving it (`z.infer<typeof X>` in five places) or copying its union by hand.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []));

describe('type exports', () => {
  it('every `export const X = named(...)` has an `export type X`', () => {
    const missing: string[] = [];
    for (const f of files(SRC)) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/export const (\w+) = named\(/g))
        if (!new RegExp(`export type ${m[1]}\\b`).test(src)) missing.push(`${f.slice(SRC.length + 1)} ${m[1]}`);
    }
    expect(missing).toEqual([]);
  });
});
