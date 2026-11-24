// Loading the shared synthetic fixtures (packages/shared/fixtures/<dataset>) for the dev seed and tests.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { FixtureBundle, FixtureFiles, type FixtureKey } from '@roverqa/shared';

const require = createRequire(import.meta.url);

/** Directory of @roverqa/shared/fixtures. */
export function sharedFixturesDir(): string {
  return dirname(dirname(require.resolve('@roverqa/shared/fixtures/taskboard/project.json')));
}

export function loadFixtureBundle(dataset = 'taskboard', root = sharedFixturesDir()): FixtureBundle {
  const keys = Object.keys(FixtureFiles) as FixtureKey[];
  return FixtureBundle.parse(Object.fromEntries(keys.map((k) => [k, JSON.parse(readFileSync(join(root, dataset, `${k}.json`), 'utf8'))])));
}
