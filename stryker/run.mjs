#!/usr/bin/env node
// Runs Stryker on the decision modules (targets.mjs), one run per target.
//
//   node stryker/run.mjs --all                 every mutant of every target; never fails on the score (ratchet.mjs
//                                              checks the scores); writes the incremental file the PR gate reuses
//   node stryker/run.mjs --base <GIT_REF>      only the lines changed since <GIT_REF> (merge base), incremental;
//                                              fails when a target's score is under its `break`
//   node stryker/run.mjs --base <REF> --list   print the mutate lists, run nothing
//   … --only <TARGET>[,<TARGET>]               run only these targets (see targets.mjs)
//
// Targets with no changed line are skipped. Reports land in reports/stryker/<target>/.
// With --base, a change under the target package's test/ folder also re-checks the whole target against the
// nightly's results (reports/stryker-incremental-<target>.json): Stryker re-runs only the mutants whose covering
// tests changed, and ratchet.mjs fails when a file's score drops. Without the nightly's results it is skipped.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { scoresFile } from './ratchet.mjs';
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

/** Whether the branch changes the target package's tests. */
function testsChanged(t) {
  return !!execFileSync('git', ['diff', '--name-only', `${base}...HEAD`, '--', `${t.pkg}/test`], { cwd: ROOT, encoding: 'utf8' }).trim();
}

/** One Stryker run of a target; true when it passed. */
function stryker(t, mutate, { incremental, noBreak }) {
  const cli = ['exec', 'stryker', 'run', join(ROOT, 'stryker/stryker.config.mjs'), '--mutate', mutate.join(',')];
  if (incremental) cli.push('--incremental');
  const r = spawnSync('pnpm', cli, {
    cwd: join(ROOT, t.pkg),
    stdio: 'inherit',
    env: { ...process.env, STRYKER_TARGET: t.name, ...(noBreak ? { STRYKER_NO_BREAK: '1' } : {}) },
  });
  if (r.status !== 0) console.log(`stryker ${t.name}: failed (exit ${r.status})`);
  return r.status === 0;
}

let failed = 0;
for (const t of TARGETS.filter((x) => !only || only.includes(x.name))) {
  const mutate = all ? mutateAll(t) : mutateChanged(t);
  const recheck = !all && testsChanged(t);
  if (!mutate.length && !recheck) {
    console.log(`stryker ${t.name}: no changed line, skipped`);
    continue;
  }
  if (mutate.length) {
    console.log(`stryker ${t.name} (break ${all ? 'off' : t.break}): ${mutate.join(' ')}`);
    if (!listOnly && !stryker(t, mutate, { incremental: true, noBreak: all })) failed++;
  }
  if (!recheck) continue;
  if (!existsSync(scoresFile(t))) {
    console.log(`stryker ${t.name}: tests changed, but there are no nightly results to compare with; the nightly ratchet checks it`);
    continue;
  }
  console.log(`stryker ${t.name} (tests changed, ratchet): ${mutateAll(t).join(' ')}`);
  if (listOnly) continue;
  if (!stryker(t, mutateAll(t), { incremental: true, noBreak: true })) failed++;
  else if (spawnSync('node', [join(ROOT, 'stryker/ratchet.mjs'), '--only', t.name], { stdio: 'inherit' }).status !== 0) failed++;
}
process.exit(failed ? 1 : 0);
