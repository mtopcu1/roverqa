#!/usr/bin/env node
// Type-escape gate (a ratchet): per package, how often production code (packages/*/src) steps around the type checker.
// scripts/ci/baselines/escapes.json holds the counts; the gate fails when one goes up. Lower counts pass; keep them
// with --update.
//
//   any          the `any` type, anywhere a type is written
//   nonNull      a non-null assertion: `value!`
//   cast         `value as T` or `<T>value`; `as const` is not a cast (it narrows, it doesn't override)
//   biomeIgnore  a `biome-ignore` comment (a lint rule switched off for the next line)
//   tsComment    a `@ts-ignore`, `@ts-expect-error` or `@ts-nocheck` comment
//
// Usage: node scripts/ci/escapes.mjs [--update]
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { packageOf, parseFile, sourceFiles, walk } from './lib/source.mjs';

const BASELINE = 'scripts/ci/baselines/escapes.json';
const inActions = process.env.GITHUB_ACTIONS === 'true';
export const KINDS = ['any', 'nonNull', 'cast', 'biomeIgnore', 'tsComment'];

const isAsConst = (n) => n.typeAnnotation?.type === 'TSTypeReference' && n.typeAnnotation.typeName?.name === 'const';

/** Escapes in one file: counts per kind, and where each one is (`kind` → [line]). */
export function countSource(file, text) {
  const ast = parseFile(file, text);
  const at = Object.fromEntries(KINDS.map((k) => [k, []]));
  walk(ast.program, (node) => {
    if (node.type === 'TSAnyKeyword') at.any.push(node.loc.start.line);
    else if (node.type === 'TSNonNullExpression') at.nonNull.push(node.loc.start.line);
    else if ((node.type === 'TSAsExpression' && !isAsConst(node)) || node.type === 'TSTypeAssertion') at.cast.push(node.loc.start.line);
  });
  for (const c of ast.comments) {
    if (/^\s*biome-ignore\b/.test(c.value)) at.biomeIgnore.push(c.loc.start.line);
    if (/^\s*@ts-(ignore|expect-error|nocheck)\b/.test(c.value.replace(/^\*+/, ''))) at.tsComment.push(c.loc.start.line);
  }
  return at;
}

/** Counts per package: `{ <package>: { any, nonNull, cast, biomeIgnore, tsComment } }`, and where each one is. */
export function measure(files = sourceFiles(), read = (f) => readFileSync(f, 'utf8')) {
  const counts = {};
  const where = {};
  for (const file of files) {
    const pkg = packageOf(file);
    counts[pkg] ??= Object.fromEntries(KINDS.map((k) => [k, 0]));
    where[pkg] ??= Object.fromEntries(KINDS.map((k) => [k, []]));
    const at = countSource(file, read(file));
    for (const k of KINDS) {
      counts[pkg][k] += at[k].length;
      where[pkg][k].push(...at[k].map((line) => `${file}:${line}`));
    }
  }
  return { counts, where };
}

/** Counts that went up: `[{ pkg, kind, now, was }]`. A package missing from the baseline counts from zero. */
export function compare(base, now) {
  const worse = [];
  for (const [pkg, counts] of Object.entries(now))
    for (const kind of KINDS) {
      const was = base[pkg]?.[kind] ?? 0;
      if (counts[kind] > was) worse.push({ pkg, kind, now: counts[kind], was });
    }
  return worse;
}

/**
 * Files this branch changed, when git can tell. In a pull-request run the checkout is the merge commit, whose first
 * parent is the base branch (the job fetches 2 commits); locally, the diff from the merge base with main.
 */
function changedFiles() {
  const diff = (...args) => spawnSync('git', ['diff', '--name-only', ...args], { encoding: 'utf8' });
  const tries = process.env.GITHUB_EVENT_NAME === 'pull_request' ? [['HEAD^1', 'HEAD']] : [['origin/main...HEAD'], ['main...HEAD']];
  for (const args of tries) {
    const r = diff(...args);
    if (r.status === 0) return new Set(`${r.stdout}\n${diff('HEAD').stdout ?? ''}`.split('\n').filter(Boolean));
  }
  return new Set();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { counts, where } = measure();
  if (process.argv.includes('--update')) {
    const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(BASELINE, `${JSON.stringify(sorted, null, 2)}\n`);
    console.log(`baseline written: ${BASELINE}`);
    process.exit(0);
  }
  const base = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const worse = compare(base, counts);
  const changed = changedFiles();
  for (const w of worse) {
    const msg = `${w.pkg}: ${w.kind} ${w.now}, baseline ${w.was}`;
    console.log(inActions ? `::error title=type escapes::${msg}` : `escapes: ${msg}`);
    // The new one is among these: those in files this branch changed first.
    const all = where[w.pkg][w.kind];
    const mine = all.filter((loc) => changed.has(loc.slice(0, loc.lastIndexOf(':'))));
    const shown = mine.length ? mine : all.slice(0, 40);
    console.log(`  ${mine.length ? 'in files this branch changed' : 'first of them'}: ${shown.join(' ')}`);
  }
  if (worse.length) {
    console.log('Type it instead (a type guard, a zod parse, a narrower type). Only if it must stay: node scripts/ci/escapes.mjs --update');
    process.exit(1);
  }
  const lower = Object.entries(counts).some(([pkg, c]) => KINDS.some((k) => c[k] < (base[pkg]?.[k] ?? 0)));
  if (lower) console.log(`Fewer escapes than the baseline: run node scripts/ci/escapes.mjs --update and commit ${BASELINE} to keep it.`);
  for (const [pkg, c] of Object.entries(counts)) console.log(`escapes: ${pkg} ${KINDS.map((k) => `${k} ${c[k]}`).join(', ')}`);
}
