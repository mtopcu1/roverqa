import { errorMessage } from '@roverqa/shared';
// Client for control's "Connect GitHub" routes (/api/github/*, outside the /api/v1 contract; see
// packages/control/src/http/github-app.ts). In fixture mode the sample data answers instead; `?gh=app|pat|none`
// picks which connection state the page shows.

export interface GitHubAppStatus {
  mode: 'app' | 'pat' | 'none';
  app: { slug: string; bot: string; installation_id: string | null; settings_url: string; install_url: string } | null;
  project: { id: string; name: string; repo: string | null; token_ref: string | null } | null;
  token: { ok: boolean; kind: 'app' | 'pat' | null; expires_at: string | null; detail: string; note: string | null } | null;
}

export interface ManifestStart {
  action_url: string;
  manifest: Record<string, unknown>;
  state: string;
}

export interface DisconnectResult {
  ok: true;
  uninstall_url: string | null;
  apps_settings_url: string;
}

export interface TestIssue {
  url: string;
  number: number;
  via: 'app' | 'pat';
}

export interface GitHubAppClient {
  readonly sample: boolean;
  status(projectId: string): Promise<GitHubAppStatus>;
  start(body: { origin: string; name?: string; org?: string; project_id?: string }): Promise<ManifestStart>;
  disconnect(): Promise<DisconnectResult>;
  testIssue(projectId: string): Promise<TestIssue>;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${import.meta.env.VITE_CONTROL_URL ?? ''}${path}`, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`Cannot reach control: ${errorMessage(e)}`);
  }
  const data = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
  if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
  return data as T;
}

const httpClient: GitHubAppClient = {
  sample: false,
  status: (id) => call('GET', `/api/github/app/status?project_id=${encodeURIComponent(id)}`),
  start: (body) => call('POST', '/api/github/app/manifest', body),
  disconnect: () => call('DELETE', '/api/github/app'),
  testIssue: (id) => call('POST', '/api/github/test-issue', { project_id: id }),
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
      return { ok: true, uninstall_url: `https://github.com/apps/${slug}`, apps_settings_url: 'https://github.com/settings/installations' };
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
