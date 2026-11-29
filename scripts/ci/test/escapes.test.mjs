// The type-escape ratchet: what counts as an escape, and when a count is worse. `node --test 'scripts/ci/test/*.test.mjs'`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare, countSource } from '../escapes.mjs';

test('counts any, non-null, casts and suppression comments; as const is not a cast', () => {
  const src = [
    'const a: any = 1;',
    'const b = a!;',
    'const c = a as string;',
    'const d = [1] as const;',
    'const e = <number>a;',
    '// biome-ignore lint/style/noParameterAssign: test',
    '// @ts-expect-error test',
    '/* @ts-ignore */',
    '// any of these words in a comment: as any, value!',
  ].join('\n');
  const at = countSource('a.ts', src);
  assert.deepEqual(at, { any: [1], nonNull: [2], cast: [3, 5], biomeIgnore: [6], tsComment: [7, 8] });
});

test('reads TSX', () => {
  assert.deepEqual(countSource('a.tsx', 'export const A = (p: any) => <div>{p!.x as string}</div>;\n'), {
    any: [1],
    nonNull: [1],
    cast: [1],
    biomeIgnore: [],
    tsComment: [],
  });
});

const zero = { any: 0, nonNull: 0, cast: 0, biomeIgnore: 0, tsComment: 0 };

test('the same or fewer escapes pass; one more fails', () => {
  const base = { a: { ...zero, cast: 2 } };
  assert.deepEqual(compare(base, { a: { ...zero, cast: 2 } }), []);
  assert.deepEqual(compare(base, { a: { ...zero, cast: 1 } }), []);
  assert.deepEqual(compare(base, { a: { ...zero, cast: 3 } }), [{ pkg: 'a', kind: 'cast', now: 3, was: 2 }]);
});

test('a new package starts from zero', () => {
  assert.deepEqual(compare({}, { b: { ...zero, any: 1 } }), [{ pkg: 'b', kind: 'any', now: 1, was: 0 }]);
});
