// The duplication ratchet fails only when a count grows past the baseline. `node --test scripts/ci/test/`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compare } from '../duplication.mjs';

const base = { clones: 1, duplicatedLines: 13 };

test('same or less duplication passes', () => {
  assert.deepEqual(compare(base, { clones: 1, duplicatedLines: 13 }), []);
  assert.deepEqual(compare(base, { clones: 0, duplicatedLines: 0 }), []);
});

test('a new clone fails', () => {
  assert.deepEqual(compare(base, { clones: 2, duplicatedLines: 30 }), ['clones: 2 (baseline 1)', 'duplicated lines: 30 (baseline 13)']);
});

test('a longer clone fails even when the count stays', () => {
  assert.deepEqual(compare(base, { clones: 1, duplicatedLines: 20 }), ['duplicated lines: 20 (baseline 13)']);
});
