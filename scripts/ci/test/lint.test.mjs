// `pnpm lint` fails on Biome warnings, not only errors. `node --test 'scripts/ci/test/*.test.mjs'`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const lintArgs = () => {
  const [bin, ...args] = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.lint.split(' ');
  assert.equal(bin, 'biome');
  assert.equal(args.at(-1), '.');
  return args.slice(0, -1);
};

const lint = (source) => {
  const dir = mkdtempSync(join(root, 'scripts/ci/test/lint-probe-'));
  try {
    const file = join(dir, 'probe.ts');
    writeFileSync(file, source);
    return spawnSync(join(root, 'node_modules/.bin/biome'), [...lintArgs(), file], { cwd: root, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test('a clean file passes', () => {
  const r = lint('export const a = 1;\n');
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('an unused import (a warning) fails the lint script', () => {
  const r = lint("import { join } from 'node:path';\n\nexport const a = 1;\n");
  assert.match(r.stdout + r.stderr, /noUnusedImports/);
  assert.notEqual(r.status, 0);
});
