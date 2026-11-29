// The mutation ratchet: per-file scores from Stryker's mutation.json, checked against the floors and the last
// passing nightly. `node --test scripts/ci/test/`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, fileScores } from '../../../stryker/ratchet.mjs';

const t = { name: 'control', pkg: 'packages/control', break: 70 };
const mutants = (killed, survived, other = {}) => [
  ...Array.from({ length: killed }, () => ({ status: 'Killed' })),
  ...Array.from({ length: survived }, () => ({ status: 'Survived' })),
  ...Object.entries(other).flatMap(([status, n]) => Array.from({ length: n }, () => ({ status }))),
];

test('a file score counts timeouts as caught and no-coverage as missed, and leaves out what never ran', () => {
  const report = {
    files: {
      'src/a.ts': { mutants: mutants(6, 1, { Timeout: 1, NoCoverage: 2, CompileError: 3, Ignored: 4, RuntimeError: 1 }) },
      'src/b.ts': { mutants: mutants(0, 0, { Ignored: 2 }) },
    },
  };
  assert.deepEqual(fileScores(t, report), { 'packages/control/src/a.ts': 70 });
});

test('scores at or above the floor and within 2 points of the last nightly pass', () => {
  const r = check(t, { 'packages/control/src/a.ts': 88 }, { 'packages/control/src/a.ts': 90 }, {});
  assert.deepEqual(r.problems, []);
});

test('a file under its target break fails when it has no floor of its own', () => {
  const r = check(t, { 'packages/control/src/a.ts': 68.5 }, {}, {});
  assert.deepEqual(r.problems, ['packages/control/src/a.ts: 68.50 is under the floor 70.00']);
});

test('a seeded floor lets a file sit under break, but not under the floor', () => {
  const floors = { 'packages/control/src/ws/scope.ts': 63.95 };
  assert.deepEqual(check(t, { 'packages/control/src/ws/scope.ts': 64 }, {}, floors).problems, []);
  assert.deepEqual(check(t, { 'packages/control/src/ws/scope.ts': 63.9 }, {}, floors).problems, [
    'packages/control/src/ws/scope.ts: 63.90 is under the floor 63.95',
  ]);
});

test('a drop of more than 2 points since the last passing nightly fails, even above the floor', () => {
  const r = check(t, { 'packages/control/src/a.ts': 85.9 }, { 'packages/control/src/a.ts': 88 }, {});
  assert.deepEqual(r.problems, ['packages/control/src/a.ts: 85.90 dropped 2.10 points since the last nightly (88.00)']);
});

test('the scores to keep are the new ones, plus earlier ones for files this report does not cover', () => {
  const r = check(t, { 'packages/control/src/a.ts': 90 }, { 'packages/control/src/a.ts': 88, 'packages/control/src/b.ts': 75 }, {});
  assert.deepEqual(r.keep, { 'packages/control/src/a.ts': 90, 'packages/control/src/b.ts': 75 });
});
