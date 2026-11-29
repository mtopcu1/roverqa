// The size ratchet: function names, line counts, and what counts as worse. `node --test 'scripts/ci/test/*.test.mjs'`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, LIMITS, measureSource } from '../size.mjs';

const body = (n) => Array.from({ length: n }, (_, i) => `  x += ${i};`).join('\n');

test('names functions by where they are written, and counts their lines', () => {
  const src = [
    'export function outer() {',
    '  const inner = () => 1;',
    '  return inner;',
    '}',
    'class Box { open() { return 1; } }',
    'it("works", () => {',
    body(3),
    '});',
    'const o = { run: function () {}, go() {} };',
  ].join('\n');
  const { lines, functions } = measureSource('a.ts', src);
  assert.equal(lines, 11);
  assert.deepEqual(
    functions.map((f) => [f.name, f.lines]),
    [
      ['outer', 4],
      ['outer > inner', 1],
      ['Box.open', 1],
      ['it(…)', 5],
      ['run', 1],
      ['go', 1],
    ],
  );
});

test('parses TSX and type assertions in .ts', () => {
  assert.equal(measureSource('a.tsx', 'export const A = () => <div>{1}</div>;\n').functions.length, 1);
  assert.equal(measureSource('a.ts', 'const b = <number>a;\n').functions.length, 0);
});

const base = {
  files: { 'packages/a/src/big.ts': 900 },
  functions: { 'packages/a/src/big.ts :: run': 150 },
};

test('the same or smaller offenders pass', () => {
  assert.deepEqual(compare(base, base), []);
  assert.deepEqual(compare(base, { files: { 'packages/a/src/big.ts': 850 }, functions: {} }), []);
});

test('a grown offender fails', () => {
  const worse = compare(base, { files: { 'packages/a/src/big.ts': 901 }, functions: { 'packages/a/src/big.ts :: run': 151 } });
  assert.deepEqual(
    worse.map((w) => w.message),
    [
      `packages/a/src/big.ts: 901 lines, was 900 (limit ${LIMITS.fileLines})`,
      `packages/a/src/big.ts :: run: 151 lines, was 150 (limit ${LIMITS.functionLines})`,
    ],
  );
});

test('a new offender fails', () => {
  const worse = compare(base, { ...base, functions: { ...base.functions, 'packages/a/src/big.ts :: other': 101 } });
  assert.deepEqual(
    worse.map((w) => w.key),
    ['packages/a/src/big.ts :: other'],
  );
});

test('an offender that moved to another file under the same name is not new', () => {
  const moved = { files: { 'packages/a/src/split/big.ts': 820 }, functions: { 'packages/a/src/split/run.ts :: run': 150 } };
  assert.deepEqual(compare(base, moved), []);
  // ...unless it grew on the way.
  const grown = { files: {}, functions: { 'packages/a/src/split/run.ts :: run': 160 } };
  assert.equal(compare(base, grown).length, 1);
});
