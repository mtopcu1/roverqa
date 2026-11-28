// Mutation testing of the decision modules (see targets.mjs). One config for every target, picked with
// STRYKER_TARGET; run it from the target's package directory:
//   cd packages/control && STRYKER_TARGET=control pnpm exec stryker run ../../stryker/stryker.config.mjs
// stryker/run.mjs does this for each target, on the whole list (nightly) or on the changed lines (PR gate).
import { join } from 'node:path';
import { mutateAll, ROOT, target } from './targets.mjs';

const t = target(process.env.STRYKER_TARGET ?? '');
const reports = join(ROOT, 'reports', 'stryker');

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  // pnpm keeps the runner in the root node_modules, out of reach of a package's own resolution.
  plugins: [join(ROOT, 'node_modules/@stryker-mutator/vitest-runner/dist/src/index.js')],
  vitest: { configFile: 'vitest.config.ts' },
  coverageAnalysis: 'perTest',
  ignoreStatic: true,
  // TypeScript 7 has no JS API, so Stryker can't read the real tsconfig; it only needs a file to point at.
  tsconfigFile: join(ROOT, 'stryker/tsconfig.stub.json'),
  // A sandbox copy of the package loses ../../tsconfig.base.json and the workspace links.
  inPlace: true,
  // Vitest doesn't type-check, and rewriting the test files in place would drop the executable bit of scripts
  // the tests spawn.
  disableTypeChecks: false,
  mutate: mutateAll(t),
  // The nightly full run only reports (STRYKER_NO_BREAK=1); the PR gate fails under `break`.
  thresholds: { high: 90, low: t.break, break: process.env.STRYKER_NO_BREAK ? null : t.break },
  incrementalFile: join(ROOT, 'reports', `stryker-incremental-${t.name}.json`),
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: join(reports, t.name, 'index.html') },
  jsonReporter: { fileName: join(reports, t.name, 'mutation.json') },
  tempDirName: join(ROOT, '.stryker-tmp', t.name),
  concurrency: Number(process.env.STRYKER_CONCURRENCY) || undefined,
  timeoutMS: 30_000,
};
