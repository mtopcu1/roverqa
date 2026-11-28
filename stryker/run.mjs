#!/usr/bin/env node
// Runs Stryker on the decision modules (targets.mjs), one run per target.
//
//   node stryker/run.mjs --all                 every mutant of every target; report only, never fails on the score
//   node stryker/run.mjs --base <GIT_REF>      only the lines changed since <GIT_REF> (merge base), incremental;
//                                              fails when a target's score is under its `break`
//   node stryker/run.mjs --base <REF> --list   print the mutate lists, run nothing
//   … --only <TARGET>[,<TARGET>]               run only these targets (see targets.mjs)
//
// Targets with no changed line are skipped. Reports land in reports/stryker/<target>/.
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fnRange, mutateAll, ROOT, TARGETS } from './targets.mjs';

const args = process.argv.slice(2);
const all = args.includes('--all');
const base = args.includes('--base') ? args[args.indexOf('--base') + 1] : null;
const listOnly = args.includes('--list');
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
if (all === !!base) {
  console.error('usage: node stryker/run.mjs --all | --base <GIT_REF> [--list]');
  process.exit(2);
}

/** New-side line numbers the diff since `base` adds or touches in one file. A pure deletion marks both neighbours. */
export function changedLines(diff) {
  const out = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) {
      if (start > 0) out.add(start);
      out.add(start + 1);
    } else for (let l = start; l < start + count; l++) out.add(l);
  }
  return out;
}

/** Sorted line numbers as `path:a-b` ranges. */
function ranges(path, lines) {
  const sorted = [...lines].sort((a, b) => a - b);
  const out = [];
  for (const l of sorted) {
    const last = out.at(-1);
    if (last && l === last[1] + 1) last[1] = l;
    else out.push([l, l]);
  }
  return out.map(([a, b]) => `${path}:${a}-${b}`);
}

function mutateChanged(t) {
  const out = [];
  for (const f of t.files) {
    const file = `${t.pkg}/${f.path}`;
    const diff = execFileSync('git', ['diff', '--unified=0', '--no-color', `${base}...HEAD`, '--', file], { cwd: ROOT, encoding: 'utf8' });
    let lines = changedLines(diff);
    if (f.fn) {
      const [a, b] = fnRange(t.pkg, f.path, f.fn);
      lines = new Set([...lines].filter((l) => l >= a && l <= b));
    }
    if (lines.size) out.push(...ranges(f.path, lines));
  }
  return out;
}

let failed = 0;
for (const t of TARGETS.filter((x) => !only || only.includes(x.name))) {
  const mutate = all ? mutateAll(t) : mutateChanged(t);
  if (!mutate.length) {
    console.log(`stryker ${t.name}: no changed line, skipped`);
    continue;
  }
  console.log(`stryker ${t.name} (break ${all ? 'off' : t.break}): ${mutate.join(' ')}`);
  if (listOnly) continue;
  const cli = ['exec', 'stryker', 'run', join(ROOT, 'stryker/stryker.config.mjs'), '--mutate', mutate.join(',')];
  if (!all) cli.push('--incremental');
  const r = spawnSync('pnpm', cli, {
    cwd: join(ROOT, t.pkg),
    stdio: 'inherit',
    env: { ...process.env, STRYKER_TARGET: t.name, ...(all ? { STRYKER_NO_BREAK: '1' } : {}) },
  });
  if (r.status !== 0) {
    failed++;
    console.log(`stryker ${t.name}: failed (exit ${r.status})`);
  }
}
process.exit(failed ? 1 : 0);
