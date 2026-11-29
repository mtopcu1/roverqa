import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blocking, compareVersions, findings } from '../osv.mjs';

// The shape osv-scanner 2 writes with --format json, trimmed to the fields the script reads.
const vuln = (id, name, events, severity) => ({
  id,
  summary: `${id} summary`,
  affected: [{ package: { ecosystem: 'npm', name }, ranges: [{ type: 'SEMVER', events }] }],
  database_specific: severity ? { severity } : {},
});
const pkg = (name, version, vulns, groups) => ({ package: { name, version, ecosystem: 'npm' }, vulnerabilities: vulns, groups });
const report = (...packages) => ({ results: [{ source: { path: 'pnpm-lock.yaml', type: 'lockfile' }, packages }] });

test('versions compare by number, pre-releases first', () => {
  assert.equal(compareVersions('1.10.0', '1.9.3'), 1);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  assert.equal(compareVersions('2.0.0-rc.1', '2.0.0'), -1);
  assert.equal(compareVersions('1.2', '1.2.1'), -1);
});

test('high or critical with a fixed version blocks; without a fix or below high it does not', () => {
  const r = report(
    pkg('a', '1.0.0', [vuln('GHSA-a', 'a', [{ introduced: '0' }, { fixed: '1.0.1' }], 'HIGH')], [{ ids: ['GHSA-a'], max_severity: '' }]),
    pkg('b', '1.0.0', [vuln('GHSA-b', 'b', [{ introduced: '0' }], 'CRITICAL')], [{ ids: ['GHSA-b'], max_severity: '9.8' }]),
    pkg(
      'c',
      '1.0.0',
      [vuln('GHSA-c', 'c', [{ introduced: '0' }, { fixed: '2.0.0' }], 'MODERATE')],
      [{ ids: ['GHSA-c'], max_severity: '5.3' }],
    ),
    pkg('d', '3.1.0', [vuln('GHSA-d', 'd', [{ introduced: '0' }, { fixed: '3.4.0' }])], [{ ids: ['GHSA-d'], max_severity: '9.1' }]),
  );
  const all = findings(r);
  assert.deepEqual(
    all.map((f) => [f.package, f.severity, f.fixed]),
    [
      ['a', 'HIGH', '1.0.1'],
      ['b', 'CRITICAL', null],
      ['c', 'MODERATE', '2.0.0'],
      ['d', 'CRITICAL', '3.4.0'],
    ],
  );
  assert.deepEqual(
    blocking(all).map((f) => f.package),
    ['a', 'd'],
  );
});

test("a fix for another range or package, or one at or below the installed version, doesn't count", () => {
  const v = vuln('GHSA-e', 'e', [{ introduced: '0' }, { fixed: '1.5.0' }], 'HIGH');
  v.affected.push({ package: { ecosystem: 'npm', name: 'other' }, ranges: [{ type: 'SEMVER', events: [{ fixed: '9.0.0' }] }] });
  const [f] = findings(report(pkg('e', '2.0.0', [v], [{ ids: ['GHSA-e'], max_severity: '7.5' }])));
  assert.equal(f.fixed, null);
  assert.deepEqual(blocking([f]), []);
});

test('the score and the advisory label: the higher one wins', () => {
  const [f] = findings(
    report(pkg('g', '1.0.0', [vuln('GHSA-g', 'g', [{ fixed: '1.1.0' }], 'MODERATE')], [{ ids: ['GHSA-g'], max_severity: '7.0' }])),
  );
  assert.equal(f.severity, 'HIGH');
  const [u] = findings(report(pkg('h', '1.0.0', [vuln('GHSA-h', 'h', [{ fixed: '1.1.0' }])], [{ ids: ['GHSA-h'] }])));
  assert.equal(u.severity, 'UNKNOWN');
});
