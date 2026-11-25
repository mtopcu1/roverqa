#!/usr/bin/env node
// Checks the `reviewed: YYYY-MM-DD` front matter of every user doc (docs/*.md; reference pages are exempt).
//
// - A page reviewed more than 90 days ago gets a warning (an annotation on GitHub). It never fails the build:
//   the weekly docs review updates the date when it reviews the page.
// - A page without a valid date fails, so new pages start with one.
//
// Usage: node scripts/docs/review-dates.mjs [--today YYYY-MM-DD]

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_AGE_DAYS = 90;
const DIR = 'docs';
const DAY_MS = 24 * 60 * 60 * 1000;

const arg = process.argv.indexOf('--today');
const today = arg > 0 ? new Date(`${process.argv[arg + 1]}T00:00:00Z`) : new Date();
const inActions = process.env.GITHUB_ACTIONS === 'true';

let errors = 0;
let stale = 0;
const files = readdirSync(DIR)
  .filter((f) => f.endsWith('.md'))
  .sort();
for (const name of files) {
  const file = join(DIR, name).split('\\').join('/');
  const text = readFileSync(file, 'utf8');
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const date = fm?.[1].match(/^reviewed:\s*(\d{4}-\d{2}-\d{2})\s*$/m)?.[1];
  const parsed = date ? new Date(`${date}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) {
    errors++;
    const msg = 'missing or invalid front matter `reviewed: YYYY-MM-DD` (see docs/STYLE.md#review-dates)';
    console.log(`${file}:1 error ${msg}`);
    if (inActions) console.log(`::error file=${file},line=1,title=Review date::${msg}`);
    continue;
  }
  const age = Math.floor((today.getTime() - parsed.getTime()) / DAY_MS);
  if (age > MAX_AGE_DAYS) {
    stale++;
    const msg = `last reviewed ${date} (${age} days ago): review the page and update the date`;
    console.log(`${file}:2 warning ${msg}`);
    if (inActions) console.log(`::warning file=${file},line=2,title=Review date::${msg}`);
  }
}
console.log(`Review dates: ${files.length} pages, ${stale} older than ${MAX_AGE_DAYS} days, ${errors} without a date.`);
if (errors > 0) process.exit(1);
