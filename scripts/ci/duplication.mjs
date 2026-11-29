#!/usr/bin/env node
// Duplication gate (a ratchet): jscpd over the packages' production code (.jscpd.json: at least 12 lines and 90
// tokens; tests and the dashboard's sample-data module are left out). Fails when the number of clones or of duplicated lines grows past scripts/ci/baselines/duplication.json.
// Fewer is fine; lower the baseline with --update so the gain is kept.
//
// Usage: node scripts/ci/duplication.mjs [--update]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const JSCPD = 'jscpd@5.4.3';
const BASELINE = 'scripts/ci/baselines/duplication.json';
const inActions = process.env.GITHUB_ACTIONS === 'true';

/** Worse than the baseline: one message per count that grew. */
export function compare(base, now) {
  const out = [];
  if (now.clones > base.clones) out.push(`clones: ${now.clones} (baseline ${base.clones})`);
  if (now.duplicatedLines > base.duplicatedLines) out.push(`duplicated lines: ${now.duplicatedLines} (baseline ${base.duplicatedLines})`);
  return out;
}

function measure() {
  const out = mkdtempSync(join(tmpdir(), 'jscpd-'));
  try {
    const r = spawnSync('pnpm', ['dlx', JSCPD, '--config', '.jscpd.json', '--reporters', 'json', '--output', out, '--silent'], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    if (r.status !== 0) throw new Error(`jscpd exited with ${r.status ?? r.signal}`);
    const report = JSON.parse(readFileSync(join(out, 'jscpd-report.json'), 'utf8'));
    const { clones, duplicatedLines } = report.statistics.total;
    const rel = (f) => relative(process.cwd(), f);
    const where = report.duplicates.map((d) => ({
      lines: d.lines,
      a: `${rel(d.firstFile.name)}:${d.firstFile.start}-${d.firstFile.end}`,
      b: `${rel(d.secondFile.name)}:${d.secondFile.start}-${d.secondFile.end}`,
    }));
    return { clones, duplicatedLines, where };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const now = measure();
  for (const c of now.where) console.log(`clone of ${c.lines} lines: ${c.a} = ${c.b}`);
  if (process.argv.includes('--update')) {
    writeFileSync(BASELINE, `${JSON.stringify({ clones: now.clones, duplicatedLines: now.duplicatedLines }, null, 2)}\n`);
    console.log(`baseline written: ${BASELINE}`);
    process.exit(0);
  }
  const base = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const worse = compare(base, now);
  if (worse.length) {
    for (const w of worse) console.log(inActions ? `::error title=duplication::${w}` : `duplication: ${w}`);
    console.log(
      'Factor the repeated code out (see the clones above). Only if the copy must stay: node scripts/ci/duplication.mjs --update',
    );
    process.exit(1);
  }
  if (now.clones < base.clones || now.duplicatedLines < base.duplicatedLines)
    console.log(`Less duplication than the baseline: run node scripts/ci/duplication.mjs --update and commit ${BASELINE} to keep it.`);
  console.log(`duplication: ${now.clones} clones, ${now.duplicatedLines} lines (baseline ${base.clones}, ${base.duplicatedLines})`);
}
