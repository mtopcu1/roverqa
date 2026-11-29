#!/usr/bin/env node
// The mutation ratchet: each file's score from a full run must stay at or above its floor and within 2 points of
// the last nightly that passed.
//
//   node stryker/ratchet.mjs [--only <TARGET>[,<TARGET>]] [--save]
//
// Reads reports/stryker/<target>/mutation.json, the floors in stryker/floors.json (a file without one gets its
// target's `break`) and the last passing scores in reports/stryker-scores-<target>.json (restored from the nightly
// cache in CI). --save writes the new scores there when the target passes, so a drop stays red until it is fixed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, TARGETS } from './targets.mjs';

/** Points a file may lose since the last passing nightly. */
export const MAX_DROP = 2;

/** Stryker's statuses: caught, missed; every other status (compile or runtime error, ignored) is left out. */
const CAUGHT = new Set(['Killed', 'Timeout']);
const MISSED = new Set(['Survived', 'NoCoverage']);

/** Score (0-100, two decimals) of each file of a Stryker JSON report, keyed by its path from the repo root. */
export function fileScores(t, report) {
  const out = {};
  for (const [path, file] of Object.entries(report.files ?? {})) {
    let caught = 0;
    let missed = 0;
    for (const m of file.mutants ?? []) {
      if (CAUGHT.has(m.status)) caught++;
      else if (MISSED.has(m.status)) missed++;
    }
    if (caught + missed === 0) continue;
    const key = isAbsolute(path) ? relative(ROOT, path) : join(t.pkg, path);
    out[key.split('\\').join('/')] = Math.round((10_000 * caught) / (caught + missed)) / 100;
  }
  return out;
}

/** What fails against the floors and the last passing scores, and the scores to keep when nothing does. */
export function check(t, scores, previous, floors) {
  const problems = [];
  for (const [file, score] of Object.entries(scores)) {
    const floor = floors[file] ?? t.break;
    const before = previous[file];
    if (score < floor) problems.push(`${file}: ${score.toFixed(2)} is under the floor ${floor.toFixed(2)}`);
    else if (before !== undefined && before - score > MAX_DROP)
      problems.push(
        `${file}: ${score.toFixed(2)} dropped ${(before - score).toFixed(2)} points since the last nightly (${before.toFixed(2)})`,
      );
  }
  return { problems, keep: { ...previous, ...scores } };
}

const readJson = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback);
export const scoresFile = (t) => join(ROOT, 'reports', `stryker-scores-${t.name}.json`);

function main(args) {
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
  const save = args.includes('--save');
  const floors = readJson(join(ROOT, 'stryker/floors.json'), {});
  let failed = 0;
  for (const t of TARGETS.filter((x) => !only || only.includes(x.name))) {
    const reportPath = join(ROOT, 'reports', 'stryker', t.name, 'mutation.json');
    if (!existsSync(reportPath)) {
      console.log(`ratchet ${t.name}: no report, skipped`);
      continue;
    }
    const scores = fileScores(t, readJson(reportPath, {}));
    const { problems, keep } = check(t, scores, readJson(scoresFile(t), {}), floors);
    for (const [file, score] of Object.entries(scores)) console.log(`ratchet ${t.name}: ${score.toFixed(2)}  ${file}`);
    if (problems.length) {
      failed++;
      for (const p of problems) console.log(`ratchet ${t.name}: FAIL ${p}`);
      continue;
    }
    if (save) writeFileSync(scoresFile(t), `${JSON.stringify(keep, null, 2)}\n`);
    console.log(`ratchet ${t.name}: ok`);
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
