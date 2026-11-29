// Shared by the size and type-escape gates: the production TypeScript files of each package, parsed with
// @babel/parser (TypeScript 7 has no JavaScript compiler API to parse with).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parse } from '@babel/parser';

/** Tracked .ts/.tsx files under packages/<name>/src, as repo-relative paths. Declaration files are left out. */
export function sourceFiles() {
  return execFileSync('git', ['ls-files', '--', ':(glob)packages/*/src/**/*.ts', ':(glob)packages/*/src/**/*.tsx'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f && !f.endsWith('.d.ts'));
}

/** `packages/<name>/…` → `<name>`. */
export const packageOf = (file) => file.split('/')[1];

export function parseFile(file, text = readFileSync(file, 'utf8')) {
  // JSX only in .tsx: in a .ts file `<T>x` is a type assertion, not an element.
  return parse(text, {
    sourceType: 'module',
    plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
    errorRecovery: false,
  });
}

const SKIP = new Set(['loc', 'start', 'end', 'extra', 'comments', 'leadingComments', 'trailingComments', 'innerComments', 'range']);

/** Depth-first walk: `enter(node, parent, ancestors)`; return false to skip the node's children. */
export function walk(node, enter, parent = null, ancestors = []) {
  if (enter(node, parent, ancestors) === false) return;
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    if (SKIP.has(key)) continue;
    const v = node[key];
    if (Array.isArray(v)) {
      for (const c of v) if (c && typeof c.type === 'string') walk(c, enter, node, ancestors);
    } else if (v && typeof v.type === 'string') walk(v, enter, node, ancestors);
  }
  ancestors.pop();
}
