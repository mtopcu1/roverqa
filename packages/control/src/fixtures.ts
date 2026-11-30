// Loading the shared synthetic fixtures (packages/shared/fixtures/<dataset>) for the dev seed and tests.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { FixtureBundle, FixtureFiles, type FixtureKey } from '@roverqa/shared';
import { StartupError } from './util/errors.js';

const require = createRequire(import.meta.url);

/** Directory of @roverqa/shared/fixtures. */
export function sharedFixturesDir(): string {
  return dirname(dirname(require.resolve('@roverqa/shared/fixtures/taskboard/project.json')));
}

export function loadFixtureBundle(dataset = 'taskboard', root = sharedFixturesDir()): FixtureBundle {
  if (!existsSync(join(root, dataset, 'project.json'))) {
    const known = readdirSync(root, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && existsSync(join(root, d.name, 'project.json')),
    );
    throw new StartupError(`unknown dataset "${dataset}"; known: ${known.map((d) => d.name).join(', ')}`);
  }
  const keys = Object.keys(FixtureFiles) as FixtureKey[];
  return FixtureBundle.parse(Object.fromEntries(keys.map((k) => [k, JSON.parse(readFileSync(join(root, dataset, `${k}.json`), 'utf8'))])));
}
