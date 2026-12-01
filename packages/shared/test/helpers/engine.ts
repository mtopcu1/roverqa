// The engine contract samples under fixtures/engine/, read fresh for every test so a test can't change another's copy.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ENGINE_FIXTURES = fileURLToPath(new URL('../../fixtures/engine/', import.meta.url));

export function engineFixture(name: string): unknown {
  return JSON.parse(readFileSync(`${ENGINE_FIXTURES}${name}.json`, 'utf8'));
}
