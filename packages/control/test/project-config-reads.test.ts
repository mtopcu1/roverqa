// A project's config is a JSON column. It is read in one place (store/projects.ts), always through the ProjectConfig
// schema, so steering, usage and health read the same defaults and shape as the API does.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../src', import.meta.url));
const OWNER = join('store', 'projects.ts');
const GENERATED = join('store', 'row-types.gen.ts');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('project config reads', () => {
  it('only store/projects.ts touches the config_json column', () => {
    const readers = tsFiles(SRC)
      .filter((f) => readFileSync(f, 'utf8').includes('config_json'))
      .map((f) => f.slice(SRC.length + 1))
      .filter((f) => f !== OWNER && f !== GENERATED);
    expect(readers).toEqual([]);
  });
});
