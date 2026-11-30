// The decision modules the mutation gate covers, grouped into one Stryker run per package and threshold.
// A file entry with `fn` mutates only that function: its line range is read from the source at run time.
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @type {{ name: string; pkg: string; break: number; files: { path: string; fn?: string }[] }[]} */
export const TARGETS = [
  {
    name: 'control-core',
    pkg: 'packages/control',
    break: 90,
    files: [{ path: 'src/findings/gate.ts' }, { path: 'src/findings/timing.ts' }],
  },
  {
    name: 'control',
    pkg: 'packages/control',
    break: 70,
    files: [
      { path: 'src/findings/dedupe.ts' },
      { path: 'src/findings/known-limits.ts' },
      { path: 'src/runs/runs.ts' },
      { path: 'src/runs/dispatcher.ts' },
      { path: 'src/findings/replay-verdict.ts', fn: 'replayVerdict' },
      { path: 'src/ws/scope.ts' },
      { path: 'src/auth.ts' },
      { path: 'src/http/csrf.ts' },
      { path: 'src/credentials/store.ts' },
      { path: 'src/hosts/hub.ts' },
    ],
  },
  {
    name: 'agent',
    pkg: 'packages/agent',
    break: 70,
    files: [{ path: 'src/explore/verify.ts' }, { path: 'src/repro/gate.ts' }],
  },
  { name: 'shared', pkg: 'packages/shared', break: 70, files: [{ path: 'src/capacity.ts' }] },
];

export function target(name) {
  const t = TARGETS.find((x) => x.name === name);
  if (!t) throw new Error(`unknown Stryker target "${name}" (one of: ${TARGETS.map((x) => x.name).join(', ')})`);
  return t;
}

/** Lines [start, end] (1-based) of `export function <fn>` up to its closing brace at column 0. */
export function fnRange(pkg, path, fn) {
  const lines = readFileSync(join(ROOT, pkg, path), 'utf8').split('\n');
  const start = lines.findIndex((l) => new RegExp(`^export (async )?function ${fn}\\b`).test(l));
  if (start < 0) throw new Error(`${pkg}/${path}: function ${fn} not found`);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  if (end < 0) throw new Error(`${pkg}/${path}: end of function ${fn} not found`);
  return [start + 1, end + 1];
}

/** The full mutate list of a target, relative to its package. */
export function mutateAll(t) {
  return t.files.map((f) => (f.fn ? `${f.path}:${fnRange(t.pkg, f.path, f.fn).join('-')}` : f.path));
}
