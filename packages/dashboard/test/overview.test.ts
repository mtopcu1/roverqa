import { readFileSync } from 'node:fs';
import { FixtureBundle } from '@roverqa/shared';
import { describe, expect, it } from 'vitest';
import { overview } from '../src/summary.js';

const load = (k: string) => JSON.parse(readFileSync(new URL(`../../shared/fixtures/taskboard/${k}.json`, import.meta.url), 'utf8'));

describe('dashboard stub', () => {
  it('summarises the sample dataset', () => {
    const b = FixtureBundle.pick({ runs: true, screens: true, flows: true, findings: true }).parse({
      runs: load('runs'),
      screens: load('screens'),
      flows: load('flows'),
      findings: load('findings'),
    });
    const o = overview(b);
    expect(o.runs).toBe(3);
    expect(o.steps).toBeGreaterThan(100);
    expect(Object.keys(o.findingsByStatus).sort()).toEqual(['confirmed', 'filed', 'suspect']);
  });
});
