import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { allowed, check, stale } from '../licences.mjs';

const policy = JSON.parse(readFileSync(new URL('../licence-policy.json', import.meta.url), 'utf8'));

test('permissive licences, LGPL and MPL pass', () => {
  for (const l of ['MIT', 'ISC', 'Apache-2.0', 'BSD-3-Clause', '0BSD', 'LGPL-3.0-or-later', 'MPL-2.0', 'CC0-1.0'])
    assert.ok(allowed(l, policy), l);
});

test('GPL-only, AGPL, SSPL, BUSL and unknown fail', () => {
  for (const l of ['GPL-2.0-only', 'GPL-3.0-or-later', 'AGPL-3.0-only', 'SSPL-1.0', 'BUSL-1.1', 'Unknown', 'UNLICENSED', ''])
    assert.ok(!allowed(l, policy), l);
});

test('OR needs one allowed side, AND needs both, WITH is judged by the licence', () => {
  assert.ok(allowed('(MIT OR GPL-3.0-only)', policy));
  assert.ok(allowed('(WTFPL OR MIT)', policy));
  assert.ok(!allowed('MIT AND GPL-3.0-only', policy));
  assert.ok(allowed('(MIT AND Zlib)', policy));
  assert.ok(allowed('MIT AND (ISC OR GPL-2.0-only)', policy));
  assert.ok(!allowed('GPL-2.0-only WITH Classpath-exception-2.0', policy));
  assert.ok(allowed('Apache-2.0 WITH LLVM-exception', policy));
});

test('non-SPDX names in package.json map through aliases', () => {
  assert.ok(allowed('MIT OR Apache', policy));
  assert.ok(allowed('SIL OPEN FONT LICENSE', policy));
});

test('check reports third-party AGPL and unknown, skips our own packages, honours a reviewed version', () => {
  const list = {
    'AGPL-3.0-only': [
      { name: '@roverqa/shared', versions: ['0.0.0'] },
      { name: 'someone-elses-agpl', versions: ['1.0.0'] },
    ],
    Unknown: [
      { name: 'union', versions: ['0.5.0'] },
      { name: 'mystery', versions: ['2.0.0'] },
    ],
    MIT: [{ name: 'fine', versions: ['1.0.0', '2.0.0'] }],
  };
  assert.deepEqual(
    check(list, policy).map((b) => `${b.name}@${b.version} ${b.licence}`),
    ['someone-elses-agpl@1.0.0 AGPL-3.0-only', 'mystery@2.0.0 Unknown'],
  );
  // A reviewed entry is pinned to its version: a new version of union is looked at again.
  assert.equal(check({ Unknown: [{ name: 'union', versions: ['0.6.0'] }] }, policy).length, 1);
  assert.deepEqual(stale({ Unknown: [{ name: 'union', versions: ['0.6.0'] }] }, policy), ['union@0.5.0']);
});
