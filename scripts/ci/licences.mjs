#!/usr/bin/env node
// Licence gate: every production dependency (the `dependencies` of the workspace packages, transitively, as pnpm
// resolves them from pnpm-lock.yaml) must be under a licence on the allowlist in scripts/ci/licence-policy.json.
// Permissive licences, LGPL and MPL pass. GPL-only, third-party AGPL, SSPL, BUSL, and a missing or unknown licence
// fail. A package whose metadata is wrong or missing is listed under `reviewed`, pinned to its version, with the
// licence a person read in its LICENSE file.
//
// Usage: node scripts/ci/licences.mjs   (needs `pnpm install`; reads `pnpm -r licenses list --prod --json`)
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const POLICY = 'scripts/ci/licence-policy.json';
const inActions = process.env.GITHUB_ACTIONS === 'true';

/** Splits an SPDX expression into tokens: ids, `AND`, `OR`, `WITH`, parentheses. */
function tokens(expr) {
  return expr.replace(/[()]/g, ' $& ').split(/\s+/).filter(Boolean);
}

/**
 * Whether an SPDX expression is allowed: `A OR B` needs one side allowed (we can choose), `A AND B` both, and
 * `A WITH exception` is judged by A. `aliases` maps non-SPDX names found in package.json (the whole
 * expression, or one id in it) to SPDX.
 */
export function allowed(expr, policy) {
  const ts = tokens(policy.aliases[expr] ?? expr);
  let i = 0;
  const id = (raw) => {
    const name = policy.aliases[raw] ?? raw;
    return policy.allow.includes(name) || policy.allow.some((a) => a.endsWith('*') && name.startsWith(a.slice(0, -1)));
  };
  const atom = () => {
    const t = ts[i++];
    if (t === '(') {
      const v = or();
      i++; // ')'
      return v;
    }
    const v = id(t);
    if (ts[i]?.toUpperCase() === 'WITH') i += 2; // a licence exception only grants more
    return v;
  };
  const and = () => {
    let v = atom();
    while (ts[i]?.toUpperCase() === 'AND') {
      i++;
      v = atom() && v;
    }
    return v;
  };
  const or = () => {
    let v = and();
    while (ts[i]?.toUpperCase() === 'OR') {
      i++;
      v = and() || v;
    }
    return v;
  };
  if (!ts.length) return false;
  return or();
}

/**
 * Packages whose licence isn't allowed: `[{ name, version, licence, reason }]`. `list` is pnpm's JSON: licence →
 * [{ name, versions }]. Workspace packages (our own AGPL code) are not dependencies and are skipped.
 */
export function check(list, policy) {
  const bad = [];
  for (const [licence, pkgs] of Object.entries(list))
    for (const p of pkgs)
      for (const version of p.versions) {
        if (policy.own.some((o) => p.name.startsWith(o))) continue;
        const reviewed = policy.reviewed[`${p.name}@${version}`];
        const actual = reviewed?.licence ?? licence;
        if (allowed(actual, policy)) continue;
        bad.push({
          name: p.name,
          version,
          licence: actual,
          reason: actual === 'Unknown' ? 'no licence in package.json' : 'not on the allowlist',
        });
      }
  return bad;
}

/** `reviewed` entries that no longer match an installed package (the version moved on): they need a new look. */
export function stale(list, policy) {
  const installed = new Set(Object.values(list).flatMap((ps) => ps.flatMap((p) => p.versions.map((v) => `${p.name}@${v}`))));
  return Object.keys(policy.reviewed).filter((k) => !installed.has(k));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const policy = JSON.parse(readFileSync(POLICY, 'utf8'));
  const r = spawnSync('pnpm', ['-r', 'licenses', 'list', '--prod', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout);
    process.exit(2);
  }
  const list = JSON.parse(r.stdout);
  const count = Object.values(list).reduce((n, ps) => n + ps.reduce((m, p) => m + p.versions.length, 0), 0);
  if (count === 0) {
    console.error('licences: pnpm listed no production dependencies. Run pnpm install first.');
    process.exit(2);
  }
  const bad = check(list, policy);
  for (const b of bad) {
    const msg = `${b.name}@${b.version}: ${b.licence} (${b.reason})`;
    console.log(inActions ? `::error title=licence::${msg}` : `licences: ${msg}`);
  }
  for (const s of stale(list, policy)) console.log(`licences: ${POLICY} reviews ${s}, which is no longer installed: remove it.`);
  if (bad.length) {
    console.log(`Replace the dependency, or, if its licence file allows it, add it to "reviewed" in ${POLICY}.`);
    process.exit(1);
  }
  console.log(`licences: ${count} production packages, all allowed`);
}
