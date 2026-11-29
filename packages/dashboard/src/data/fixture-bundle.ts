// Browser loader for the sample dataset. Imported dynamically only when VITE_DATA=fixtures, so a production build
// for control does not ship the fixtures.
import { FixtureBundle, HostFixtureFiles, SettingsFixtureFiles } from '@roverqa/shared';
import account_limits from '@roverqa/shared/fixtures/taskboard/account_limits.json';
import agents from '@roverqa/shared/fixtures/taskboard/agents.json';
import claims from '@roverqa/shared/fixtures/taskboard/claims.json';
import corrections from '@roverqa/shared/fixtures/taskboard/corrections.json';
import derivations from '@roverqa/shared/fixtures/taskboard/derivations.json';
import findings from '@roverqa/shared/fixtures/taskboard/findings.json';
import flows from '@roverqa/shared/fixtures/taskboard/flows.json';
import health from '@roverqa/shared/fixtures/taskboard/health.json';
import hosts from '@roverqa/shared/fixtures/taskboard/hosts.json';
import jobs from '@roverqa/shared/fixtures/taskboard/jobs.json';
import observations from '@roverqa/shared/fixtures/taskboard/observations.json';
import project from '@roverqa/shared/fixtures/taskboard/project.json';
import runs from '@roverqa/shared/fixtures/taskboard/runs.json';
import screen_members from '@roverqa/shared/fixtures/taskboard/screen_members.json';
import screens from '@roverqa/shared/fixtures/taskboard/screens.json';
import secrets from '@roverqa/shared/fixtures/taskboard/secrets.json';
import sessions from '@roverqa/shared/fixtures/taskboard/sessions.json';
import steps from '@roverqa/shared/fixtures/taskboard/steps.json';
import transitions from '@roverqa/shared/fixtures/taskboard/transitions.json';
import uncertain_pairs from '@roverqa/shared/fixtures/taskboard/uncertain_pairs.json';
import usage_cap_events from '@roverqa/shared/fixtures/taskboard/usage_cap_events.json';
import usage_caps from '@roverqa/shared/fixtures/taskboard/usage_caps.json';
import usage_records from '@roverqa/shared/fixtures/taskboard/usage_records.json';
import type { Api } from './api.js';
import type { FixtureGitHubMode } from './fixture-github.js';
import { createFixtureApi, type FixtureOptions } from './fixtures.js';

const blobs = import.meta.glob<string>('../../../shared/fixtures/blobs/*.png', { eager: true, query: '?url', import: 'default' });
const blobBySha = new Map(Object.entries(blobs).map(([path, url]) => [path.split('/').pop()!.replace('.png', ''), url]));

export function loadFixtureApi(opts: FixtureOptions = {}): Api {
  const bundle = FixtureBundle.parse({
    project,
    agents,
    runs,
    jobs,
    sessions,
    steps,
    observations,
    derivations,
    screens,
    screen_members,
    transitions,
    flows,
    corrections,
    uncertain_pairs,
    findings,
    claims,
    usage_records,
    account_limits,
  });
  const settings = {
    secrets: SettingsFixtureFiles.secrets.parse(secrets),
    health: SettingsFixtureFiles.health.parse(health),
    usage_caps: SettingsFixtureFiles.usage_caps.parse(usage_caps),
    usage_cap_events: SettingsFixtureFiles.usage_cap_events.parse(usage_cap_events),
  };
  return createFixtureApi(bundle, {
    blobUrl: (sha) => blobBySha.get(sha) ?? '',
    hosts: HostFixtureFiles.hosts.parse(hosts),
    settings,
    controlUrl: window.location.origin,
    github: githubMode(new URLSearchParams(window.location.search).get('gh')),
    ...opts,
  });
}

/** `?gh=app|pat|none` picks the GitHub connection state the settings page starts in. */
function githubMode(q: string | null): FixtureGitHubMode {
  return q === 'app' || q === 'none' ? q : 'pat';
}
