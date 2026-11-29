#!/usr/bin/env node
// Reads an OSV-Scanner JSON report (osv-scanner scan source --lockfile pnpm-lock.yaml --format json) and decides.
//
//   node scripts/ci/osv.mjs <REPORT.json>            pull requests: fail on a high or critical vulnerability that has
//                                                    a fixed version (one we can act on); list the rest
//   node scripts/ci/osv.mjs <REPORT.json> --report   nightly: a Markdown table of every vulnerability first, then
//                                                    the same check, so a new advisory against an unchanged lockfile
//                                                    turns the nightly red
//
// High or critical: a CVSS score of 7.0 or more (the scanner's max_severity for the group), or a GitHub advisory
// severity of HIGH or CRITICAL. Vulnerabilities ignored in osv-scanner.toml never reach the report.
import { readFileSync } from 'node:fs';

const inActions = process.env.GITHUB_ACTIONS === 'true';

/** Compares two versions by their numeric parts (1.10.0 > 1.9.3). Pre-release tags sort before the release. */
export function compareVersions(a, b) {
  const [ma, pa] = String(a).split('-', 2);
  const [mb, pb] = String(b).split('-', 2);
  const na = ma.split('.').map(Number);
  const nb = mb.split('.').map(Number);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  return pa < pb ? -1 : 1;
}

const LEVELS = ['LOW', 'MODERATE', 'HIGH', 'CRITICAL'];
const fromScore = (s) => (s >= 9 ? 'CRITICAL' : s >= 7 ? 'HIGH' : s >= 4 ? 'MODERATE' : s > 0 ? 'LOW' : null);

/** The higher of the CVSS score and the advisories' own labels; 'UNKNOWN' if there is neither. */
export function severity(group, vulns) {
  const labels = [fromScore(Number.parseFloat(group.max_severity)), ...vulns.map((v) => v.database_specific?.severity?.toUpperCase())];
  const known = labels.filter((l) => LEVELS.includes(l));
  return known.length ? known.reduce((a, b) => (LEVELS.indexOf(b) > LEVELS.indexOf(a) ? b : a)) : 'UNKNOWN';
}

/** The lowest fixed version above `version` that any of the advisories names for this package, or null. */
export function fixedVersion(pkg, vulns) {
  const fixes = vulns
    .flatMap((v) => v.affected ?? [])
    .filter((a) => a.package?.name === pkg.name && (!a.package.ecosystem || a.package.ecosystem === pkg.ecosystem))
    .flatMap((a) => a.ranges ?? [])
    .flatMap((r) => r.events ?? [])
    .map((e) => e.fixed)
    .filter((f) => f && compareVersions(f, pkg.version) > 0)
    .sort(compareVersions);
  return fixes[0] ?? null;
}

/** One row per vulnerability group (one problem with its aliases) per package. */
export function findings(report) {
  const out = [];
  for (const result of report.results ?? [])
    for (const p of result.packages ?? []) {
      const byId = new Map((p.vulnerabilities ?? []).map((v) => [v.id, v]));
      for (const g of p.groups ?? []) {
        const vulns = g.ids.map((id) => byId.get(id)).filter(Boolean);
        out.push({
          package: p.package.name,
          version: p.package.version,
          ids: g.ids,
          severity: severity(g, vulns),
          fixed: fixedVersion(p.package, vulns),
          summary: vulns.find((v) => v.summary)?.summary ?? '',
        });
      }
    }
  return out;
}

/** The findings that fail a pull request: high or critical, with a fix to move to. */
export const blocking = (fs) => fs.filter((f) => (f.severity === 'HIGH' || f.severity === 'CRITICAL') && f.fixed);

const row = (f) =>
  `| ${f.package} | ${f.version} | ${f.severity} | ${f.fixed ?? 'none'} | ${f.ids.join(', ')} | ${f.summary.replace(/\|/g, '/')} |`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node scripts/ci/osv.mjs <REPORT.json> [--report]');
    process.exit(2);
  }
  const all = findings(JSON.parse(readFileSync(file, 'utf8')));
  if (process.argv.includes('--report')) {
    const order = (f) => -LEVELS.indexOf(f.severity);
    console.log(`## OSV-Scanner: ${all.length} vulnerabilities in pnpm-lock.yaml\n`);
    if (all.length) {
      console.log('| Package | Version | Severity | Fixed in | IDs | Summary |\n|---|---|---|---|---|---|');
      for (const f of [...all].sort((a, b) => order(a) - order(b) || a.package.localeCompare(b.package))) console.log(row(f));
    }
    console.log('');
  }
  const bad = blocking(all);
  for (const f of bad) {
    const msg = `${f.package}@${f.version}: ${f.severity} ${f.ids.join(', ')}, fixed in ${f.fixed}. ${f.summary}`;
    console.log(inActions ? `::error title=vulnerable dependency::${msg}` : `osv: ${msg}`);
  }
  const rest = all.length - bad.length;
  if (rest) console.log(`osv: ${rest} other finding(s) below high or without a fix; the nightly report lists them.`);
  if (bad.length) {
    console.log('Update the dependency to the fixed version (pnpm update, or an override in pnpm-workspace.yaml). If it');
    console.log("can't affect us, ignore it in osv-scanner.toml with a reason and an ignoreUntil date.");
    process.exit(1);
  }
  console.log(`osv: no high or critical vulnerability with a fix (${all.length} finding(s) in all)`);
}
