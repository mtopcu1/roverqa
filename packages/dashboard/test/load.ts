// Loads the sample dataset from @roverqa/shared for tests (validated by the contract's FixtureBundle schema).
import { readFileSync } from 'node:fs';
import { FixtureBundle, FixtureFiles } from '@roverqa/shared';

export function loadBundle(): FixtureBundle {
  const raw: Record<string, unknown> = {};
  for (const k of Object.keys(FixtureFiles)) {
    raw[k] = JSON.parse(readFileSync(new URL(`../../shared/fixtures/taskboard/${k}.json`, import.meta.url), 'utf8'));
  }
  return FixtureBundle.parse(raw);
}
