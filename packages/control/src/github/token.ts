// GitHub credentials for a project, resolved at the point of use (never stored resolved, never logged).
//
// getGitHubToken(project) picks, in this order:
//   1. the GitHub App from Settings → GitHub & issues (manifest flow): a 1-hour installation token for the project's
//      repo, cached until 5 minutes before it expires;
//   2. the personal access token behind the project's `token_ref` (`env:NAME` or `secret:NAME`);
//   3. otherwise a ControlError('unavailable') that says what to set up.
//
// The issue filer only knows a synchronous `resolveSecret(ref)` and a fetch. `filerDeps()` bridges it: while an app
// is connected, resolveSecret hands out a placeholder, and the wrapping fetch swaps it for a real token (picked by
// the repo in the request URL) right before the request leaves control. The placeholder never reaches GitHub.

import type { ProjectConfig } from '@roverqa/shared';
import type { Redactor } from '../credentials/redact.js';
import { ControlError } from '../util/errors.js';
import { type AppCredentials, type AppSecretStore, readAppCredentials } from './app/credentials.js';
import { appJwt } from './app/jwt.js';
import type { FetchLike } from './client.js';

export interface SecretResolver {
  resolve?: (ref: string) => string | null;
  resolveRef?: (ref: string) => string | null;
}

export function resolveSecretRef(ref: string, store: unknown, env: NodeJS.ProcessEnv = process.env): string | null {
  if (ref.startsWith('env:')) return env[ref.slice(4)] || null;
  if (ref.startsWith('secret:')) {
    const s = store as SecretResolver | null;
    let fromStore: string | null | undefined = null;
    try {
      fromStore = typeof s?.resolve === 'function' ? s.resolve(ref) : s?.resolveRef?.(ref);
    } catch {
      fromStore = null;
    }
    if (fromStore) return fromStore;
    const name = ref
      .slice(7)
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '_');
    return env[`ROVERQA_SECRET_${name}`] || null;
  }
  return null;
}

export interface GitHubAuth {
  kind: 'app' | 'pat';
  /** Never log or return this through the API. */
  token: string;
  /** Installation tokens expire after an hour; null for a PAT (its expiry comes from GitHub's response headers). */
  expires_at: string | null;
  app: { slug: string; bot: string; installation_id: string; permissions: Record<string, string> } | null;
  /** Set when an app is connected but couldn't serve this repo, so the PAT was used instead. */
  note: string | null;
}

type Target = Pick<NonNullable<ProjectConfig['github']>, 'repo' | 'token_ref'>;

export interface TokenProviderDeps {
  secrets: AppSecretStore;
  fetch: FetchLike;
  apiBase: string;
  now: () => number;
  redactor?: Redactor;
  env?: NodeJS.ProcessEnv;
}

/** Refresh an installation token this long before it expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
/** Remember which installation serves a repo for this long. */
const INSTALLATION_TTL_MS = 60 * 60_000;
const PLACEHOLDER = 'roverqa-github-app:';

export class GitHubTokenProvider {
  private tokens = new Map<string, GitHubAuth & { expires_ms: number }>();
  private inflight = new Map<string, Promise<GitHubAuth & { expires_ms: number }>>();
  private installs = new Map<string, { id: string; at: number }>();

  constructor(private readonly d: TokenProviderDeps) {}

  /** The GitHub API transport and base URL (tests inject a mock). */
  http(): { fetch: FetchLike; apiBase: string } {
    return { fetch: this.d.fetch, apiBase: this.d.apiBase };
  }

  /** The connected app (id, slug, key), or null. */
  app(): AppCredentials | null {
    return readAppCredentials(this.d.secrets, this.d.redactor);
  }

  appConnected(): boolean {
    return this.app() !== null;
  }

  /** Token for a project's repo: installation token, else PAT, else `unavailable`. */
  async getGitHubToken(project: Pick<ProjectConfig, 'github'> & { id?: string }): Promise<GitHubAuth> {
    const gh = project.github;
    if (!gh) throw new ControlError('unavailable', `project ${project.id ?? '(unsaved)'} has no GitHub target configured`);
    return this.forTarget(gh);
  }

  async forTarget(gh: Target): Promise<GitHubAuth> {
    const app = this.app();
    let appError: ControlError | null = null;
    if (app) {
      try {
        const { expires_ms: _, ...auth } = await this.installationToken(app, gh.repo);
        return auth;
      } catch (e) {
        if (!(e instanceof ControlError)) throw e;
        appError = e;
      }
    }
    const pat = resolveSecretRef(gh.token_ref, this.d.secrets, this.d.env);
    if (pat)
      return {
        kind: 'pat',
        token: pat,
        expires_at: null,
        app: null,
        note: appError ? `${appError.message}; using the personal token ${gh.token_ref}` : null,
      };
    if (appError) throw appError;
    throw new ControlError(
      'unavailable',
      `no GitHub credentials for ${gh.repo}: connect GitHub in Settings → GitHub & issues, or set ${gh.token_ref}`,
    );
  }

  /** Forget cached tokens and installations (after Disconnect / Reconnect, or a 401). */
  invalidate(repo?: string): void {
    for (const [k, v] of this.tokens) {
      if (repo && !k.endsWith(`:${repo}`)) continue;
      this.d.redactor?.remove(v.token);
      this.tokens.delete(k);
    }
    if (repo) this.installs.delete(repo);
    else this.installs.clear();
  }

  /** JWT-authenticated request to an /app/* (or /repos/…/installation) endpoint. */
  async appRequest<T>(app: AppCredentials, method: string, path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
    const res = await this.d.fetch(`${this.d.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${appJwt(app.id, app.pem, this.d.now())}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'roverqa',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = res.status === 204 ? null : ((await res.json().catch(() => null)) as T | null);
    return { status: res.status, data };
  }

  private async installationFor(app: AppCredentials, repo: string): Promise<string> {
    const hit = this.installs.get(repo);
    if (hit && this.d.now() - hit.at < INSTALLATION_TTL_MS) return hit.id;
    const r = await this.appRequest<{ id: number }>(app, 'GET', `/repos/${repo}/installation`);
    if (r.status === 401)
      throw new ControlError(
        'unavailable',
        `GitHub rejected the app ${app.slug} (deleted, or its key was revoked): reconnect GitHub in Settings → GitHub & issues`,
      );
    if (r.status === 404)
      throw new ControlError(
        'unavailable',
        `the GitHub App ${app.slug} is not installed on ${repo}: install it at https://github.com/apps/${app.slug}/installations/new`,
      );
    if (r.status >= 300 || !r.data?.id)
      throw new ControlError('unavailable', `GitHub answered ${r.status} looking up the app installation for ${repo}`);
    const id = String(r.data.id);
    this.installs.set(repo, { id, at: this.d.now() });
    return id;
  }

  private async installationToken(app: AppCredentials, repo: string): Promise<GitHubAuth & { expires_ms: number }> {
    const key = `${app.id}:${repo}`;
    const cached = this.tokens.get(key);
    if (cached && cached.expires_ms - this.d.now() > REFRESH_MARGIN_MS) return cached;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.mint(app, repo, key).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async mint(app: AppCredentials, repo: string, key: string): Promise<GitHubAuth & { expires_ms: number }> {
    const installation = await this.installationFor(app, repo);
    const name = repo.split('/')[1]!;
    const r = await this.appRequest<{ token: string; expires_at: string; permissions?: Record<string, string> }>(
      app,
      'POST',
      `/app/installations/${installation}/access_tokens`,
      { repositories: [name] },
    );
    if (r.status === 401 || r.status === 404) this.installs.delete(repo);
    if (r.status === 401)
      throw new ControlError('unavailable', `GitHub rejected the app ${app.slug}: reconnect GitHub in Settings → GitHub & issues`);
    if (r.status === 404 || r.status === 422)
      throw new ControlError(
        'unavailable',
        `the GitHub App ${app.slug} has no access to ${repo}: add the repo to the app's installation on GitHub`,
      );
    if (r.status !== 201 && r.status !== 200)
      throw new ControlError('unavailable', `GitHub answered ${r.status} creating an installation token`);
    if (!r.data?.token) throw new ControlError('unavailable', 'GitHub returned no installation token');
    const expiresMs = Date.parse(r.data.expires_at);
    const auth = {
      kind: 'app' as const,
      token: r.data.token,
      expires_at: Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : null,
      expires_ms: Number.isFinite(expiresMs) ? expiresMs : this.d.now() + 50 * 60_000,
      app: { slug: app.slug, bot: `${app.slug}[bot]`, installation_id: installation, permissions: r.data.permissions ?? {} },
      note: null,
    };
    const old = this.tokens.get(key);
    if (old) this.d.redactor?.remove(old.token);
    this.d.redactor?.add(auth.token);
    this.tokens.set(key, auth);
    return auth;
  }

  // -------------------------------------------------------------------------------------- the issue filer's view

  /**
   * `resolveSecret` and `fetch` for the IssueFiler. With an app connected, resolveSecret returns a placeholder and
   * the fetch resolves the real token (app, else PAT) per request; without one, both behave as before.
   */
  filerDeps(inner: FetchLike): { resolveSecret: (ref: string) => string | null; fetch: FetchLike } {
    return {
      resolveSecret: (ref) => (this.appConnected() ? `${PLACEHOLDER}${ref}` : resolveSecretRef(ref, this.d.secrets, this.d.env)),
      fetch: async (url, init) => {
        const auth = init.headers.authorization ?? '';
        if (!auth.startsWith(`Bearer ${PLACEHOLDER}`)) return inner(url, init);
        const ref = auth.slice(`Bearer ${PLACEHOLDER}`.length);
        const m = /\/repos\/([^/]+)\/([^/?#]+)/.exec(url);
        if (!m) throw new ControlError('internal', 'GitHub request without a repo in its path');
        const repo = `${m[1]}/${m[2]}`;
        const send = async () => {
          const t = await this.forTarget({ repo, token_ref: ref });
          return { t, res: await inner(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${t.token}` } }) };
        };
        const first = await send();
        if (first.res.status !== 401 || first.t.kind !== 'app') return first.res;
        // A revoked or rotated installation token: mint a fresh one once.
        this.invalidate(repo);
        return (await send()).res;
      },
    };
  }
}
