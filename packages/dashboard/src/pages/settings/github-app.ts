// Client for control's "Connect GitHub" routes (/api/github/*, in the contract: see packages/shared/src/api.ts and
// packages/control/src/http/github-app.ts). Every response is parsed with its contract schema. In fixture mode the
// sample data answers instead; `?gh=app|pat|none` picks which connection state the page shows.
import {
  ApiError,
  errorMessage,
  type GitHubAppDisconnect,
  GitHubAppDisconnect as GitHubAppDisconnectSchema,
  type GitHubAppManifest,
  type GitHubAppManifestRequest,
  GitHubAppManifest as GitHubAppManifestSchema,
  type GitHubAppStatus,
  GitHubAppStatus as GitHubAppStatusSchema,
  type GitHubTestIssue,
  GitHubTestIssue as GitHubTestIssueSchema,
  getRoute,
  type OperationId,
} from '@roverqa/shared';
import type { z } from 'zod';

export type { GitHubAppStatus };
export type ManifestStart = GitHubAppManifest;
export type DisconnectResult = GitHubAppDisconnect;
export type TestIssue = GitHubTestIssue;

export interface GitHubAppClient {
  readonly sample: boolean;
  status(projectId: string): Promise<GitHubAppStatus>;
  start(body: GitHubAppManifestRequest): Promise<ManifestStart>;
  disconnect(): Promise<DisconnectResult>;
  testIssue(projectId: string): Promise<TestIssue>;
}

async function call<S extends z.ZodType>(
  op: OperationId,
  schema: S,
  opts: { query?: Record<string, string>; body?: unknown } = {},
): Promise<z.output<S>> {
  const route = getRoute(op);
  const q = opts.query ? `?${new URLSearchParams(opts.query)}` : '';
  let res: Response;
  try {
    res = await fetch(`${import.meta.env.VITE_CONTROL_URL ?? ''}${route.path}${q}`, {
      method: route.method.toUpperCase(),
      credentials: 'same-origin',
      headers:
        opts.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch (e) {
    throw new Error(`Cannot reach control: ${errorMessage(e)}`);
  }
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(ApiError.safeParse(data).data?.error.message ?? `HTTP ${res.status}`);
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(`control sent an unexpected ${op} answer`);
  return parsed.data;
}

const httpClient: GitHubAppClient = {
  sample: false,
  status: (id) => call('getGitHubAppStatus', GitHubAppStatusSchema, { query: { project_id: id } }),
  start: (body) => call('startGitHubApp', GitHubAppManifestSchema, { body }),
  disconnect: () => call('disconnectGitHubApp', GitHubAppDisconnectSchema),
  testIssue: (id) => call('fileGitHubTestIssue', GitHubTestIssueSchema, { body: { project_id: id } }),
};

/** Sample data for `--mode fixtures` (and the Playwright run): no network, no GitHub. */
function fixtureClient(initial: GitHubAppStatus['mode']): GitHubAppClient {
  let mode = initial;
  const slug = 'rover-qa-taskboard';
  return {
    sample: true,
    status: async (id) => ({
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
      project: { id, name: 'TaskBoard (sample)', repo: 'example-org/taskboard', token_ref: 'secret:GITHUB_TOKEN' },
      token:
        mode === 'none'
          ? {
              ok: false,
              kind: null,
              expires_at: null,
              detail:
                'no GitHub credentials for example-org/taskboard: connect GitHub in Settings → GitHub & issues, or set secret:GITHUB_TOKEN',
              note: null,
            }
          : { ok: true, kind: mode, expires_at: mode === 'app' ? '2026-11-25T11:00:00.000Z' : null, detail: 'token valid', note: null },
    }),
    start: async (body) => ({
      action_url: `https://github.com/settings/apps/new?state=sample`,
      manifest: { name: body.name ?? 'Rover QA (TaskBoard (sample))' },
      state: 'sample',
    }),
    disconnect: async () => {
      mode = 'pat';
      return {
        ok: true,
        deleted: [],
        uninstall_url: `https://github.com/apps/${slug}`,
        apps_settings_url: 'https://github.com/settings/installations',
      };
    },
    testIssue: async () => ({ url: 'https://github.com/example-org/taskboard/issues/42', number: 42, via: mode === 'app' ? 'app' : 'pat' }),
  };
}

let client: GitHubAppClient | null = null;

export function githubAppClient(): GitHubAppClient {
  if (client) return client;
  if (import.meta.env.VITE_DATA === 'fixtures') {
    const q = new URLSearchParams(window.location.search).get('gh');
    client = fixtureClient(q === 'app' || q === 'none' ? q : 'pat');
  } else client = httpClient;
  return client;
}

/** Send the browser to GitHub with the manifest (a form POST: GitHub's manifest flow requires it). */
export function submitManifest(start: ManifestStart): void {
  const form = document.createElement('form');
  form.method = 'post';
  form.action = start.action_url;
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'manifest';
  input.value = JSON.stringify(start.manifest);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

/** GitHub's "new fine-grained token" page, pre-filled with the permissions Rover needs on one owner's repos. */
export function fineGrainedTokenUrl(repo: string | null): string {
  const q = new URLSearchParams({
    name: 'Rover QA',
    description: 'Rover QA files confirmed findings as issues and pushes screenshots to an evidence branch.',
    expires_in: '90',
    issues: 'write',
    contents: 'write',
    metadata: 'read',
  });
  const owner = repo?.split('/')[0];
  if (owner) q.set('target_name', owner);
  return `https://github.com/settings/personal-access-tokens/new?${q}`;
}
