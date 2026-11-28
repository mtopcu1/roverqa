#!/usr/bin/env node
// Fork pull requests must never run on self-hosted runners: a fork's code (pnpm install, tests, e2e/run.sh with
// Docker) would run on a persistent machine. Every `runs-on` that can pick a self-hosted runner (the RQ_RUNS_ON*
// repository variables, or a literal `self-hosted` label) must send a pull request from another repository to
// GitHub-hosted `ubuntu-latest`:
//
//   runs-on: ${{ github.event.pull_request.head.repo.full_name == github.repository && fromJSON(vars.RQ_RUNS_ON || '"ubuntu-latest"') || 'ubuntu-latest' }}
//
// Usage: node scripts/ci/check-runs-on.mjs [workflow dir]   (exit 1 on any unguarded runs-on)

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.argv[2] ?? '.github/workflows';
const GUARD = 'github.event.pull_request.head.repo.full_name == github.repository &&';
const inActions = process.env.GITHUB_ACTIONS === 'true';

/** Problems in one workflow's text, as [line, message]. */
export function check(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*runs-on:\s*(.*)$/);
    if (!m) continue;
    // A block value (list on the following lines) is read up to the next key at the same or a lower indent.
    let value = m[1];
    const indent = lines[i].search(/\S/);
    for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) value += ` ${lines[j]}`;
    const selfHosted = /vars\.RQ_RUNS_ON/.test(value) || /self-hosted/.test(value);
    if (!selfHosted) continue;
    const guarded = value.includes(GUARD) && value.indexOf(GUARD) < value.search(/vars\.RQ_RUNS_ON|self-hosted/);
    if (!guarded) out.push([i + 1, `runs-on can pick a self-hosted runner for a fork PR: guard it with "${GUARD} … || 'ubuntu-latest'"`]);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let errors = 0;
  for (const name of readdirSync(DIR)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()) {
    const file = join(DIR, name);
    for (const [line, msg] of check(readFileSync(file, 'utf8'))) {
      errors++;
      console.log(`${file}:${line} ${msg}`);
      if (inActions) console.log(`::error file=${file},line=${line},title=Self-hosted runner guard::${msg}`);
    }
  }
  console.log(
    errors ? `Runner guard: ${errors} unguarded runs-on.` : 'Runner guard: every self-hosted runs-on is guarded against fork PRs.',
  );
  process.exit(errors ? 1 : 0);
}
