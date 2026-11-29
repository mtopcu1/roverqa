// Fixture mode: the "Connect GitHub" routes (/api/github/*) answered from sample data, so Settings › GitHub works
// without control or GitHub. `mode` is the connection state the page starts in (`?gh=app|pat|none` in the URL picks
// it, see fixture-bundle.ts); disconnecting the app falls back to the personal token, as control does.
import type { ApiResponse, GitHubAppStatus, ProjectConfig } from '@roverqa/shared';
import type { CallArgs } from './api.js';

export type FixtureGitHubMode = GitHubAppStatus['mode'];
type GitHubOp = 'getGitHubAppStatus' | 'startGitHubApp' | 'disconnectGitHubApp' | 'fileGitHubTestIssue';

export function fixtureGitHub(
  project: () => ProjectConfig,
  initial: FixtureGitHubMode = 'pat',
): { [O in GitHubOp]: (a: CallArgs<O>) => ApiResponse<O> } {
  let mode = initial;
  const slug = 'rover-qa-taskboard';
  return {
    getGitHubAppStatus: () => {
      const p = project();
      const repo = p.github?.repo ?? null;
      return {
        mode,
        app:
          mode === 'app'
            ? {
                slug,
                bot: `${slug}[bot]`,
                installation_id: '12345678',
                settings_url: `https://github.com/apps/${slug}`,
                install_url: `https://github.com/apps/${slug}/installations/new`,
              }
            : null,
        project: { id: p.id, name: p.name, repo, token_ref: p.github?.token_ref ?? null },
        token:
          mode === 'none'
            ? {
                ok: false,
                kind: null,
                expires_at: null,
                detail: `no GitHub credentials for ${repo ?? 'the repo'}: connect GitHub in Settings → GitHub & issues`,
                note: null,
              }
            : { ok: true, kind: mode, expires_at: mode === 'app' ? '2026-11-25T11:00:00.000Z' : null, detail: 'token valid', note: null },
      };
    },
    startGitHubApp: (a) => ({
      action_url: 'https://github.com/settings/apps/new?state=sample',
      manifest: { name: a.body?.name ?? `Rover QA (${project().name})` },
      state: 'sample',
    }),
    disconnectGitHubApp: () => {
      mode = 'pat';
      return {
        ok: true,
        deleted: [],
        uninstall_url: `https://github.com/apps/${slug}`,
        apps_settings_url: 'https://github.com/settings/installations',
      };
    },
    fileGitHubTestIssue: () => ({
      url: 'https://github.com/example-org/taskboard/issues/42',
      number: 42,
      via: mode === 'app' ? 'app' : 'pat',
    }),
  };
}
