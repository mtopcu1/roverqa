// Loads the sample dataset from @roverqa/shared for tests (validated by the contract's FixtureBundle schema).
import { readFileSync } from 'node:fs';
import { FixtureBundle, FixtureFiles, type Host, HostFixtureFiles, SettingsFixtureFiles } from '@roverqa/shared';
import type { SettingsFixtures } from '../src/data/fixtures.js';

const read = (k: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../shared/fixtures/taskboard/${k}.json`, import.meta.url), 'utf8'));

export function loadBundle(): FixtureBundle {
  const raw: Record<string, unknown> = {};
  for (const k of Object.keys(FixtureFiles)) {
    raw[k] = JSON.parse(readFileSync(new URL(`../../shared/fixtures/taskboard/${k}.json`, import.meta.url), 'utf8'));
  }
  return FixtureBundle.parse(raw);
}

export function loadHosts(): Host[] {
  return HostFixtureFiles.hosts.parse(
    JSON.parse(readFileSync(new URL('../../shared/fixtures/taskboard/hosts.json', import.meta.url), 'utf8')),
  );
}

export function loadSettings(): SettingsFixtures {
  return {
    secrets: SettingsFixtureFiles.secrets.parse(read('secrets')),
    health: SettingsFixtureFiles.health.parse(read('health')),
    usage_caps: SettingsFixtureFiles.usage_caps.parse(read('usage_caps')),
    usage_cap_events: SettingsFixtureFiles.usage_cap_events.parse(read('usage_cap_events')),
  };
}
