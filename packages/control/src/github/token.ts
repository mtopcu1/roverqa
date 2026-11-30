// GitHub credentials for a project, resolved at the point of use (never stored resolved, never logged).
//
// getGitHubToken(project) picks, in this order:
//   1. the GitHub App from Settings → GitHub & issues (manifest flow): a 1-hour installation token for the project's
//      repo, cached until 5 minutes before it expires;
//   2. the personal access token behind the project's `token_ref` (`env:NAME` or `secret:NAME`, resolved by the
//      secret store);
//   3. otherwise a ControlError('unavailable') that says what to set up.
//
// Everything that calls GitHub for a project goes through `client(target)` or `request(target, …)`: one transport,
// the token resolved per request, one re-mint when GitHub rejects an installation token.

import type { ProjectConfig } from '@roverqa/shared';
import type { Redactor } from '../credentials/redact.js';
import { ControlError } from '../util/errors.js';
import { type AppCredentials, type AppSecretStore, readAppCredentials } from './app/credentials.js';
import { appJwt } from './app/jwt.js';
import {
  type FetchLike,
  type FetchResult,
  GITHUB_TIMEOUT_MS,
  type GitHubAuthKind,
  GitHubClient,
  githubFetch,
  redactTokens,
} from './client.js';
import { forbiddenAdvice, GITHUB_SETTINGS, noGitHubRepo } from './errors.js';

export interface GitHubAuth {
  kind: GitHubAuthKind;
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
}

/** Refresh an installation token this long before it expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
/** Remember which installation serves a repo for this long. */
const INSTALLATION_TTL_MS = 60 * 60_000;
/** What a client built by `client()` carries instead of a token; the transport puts the real one in. */
const PLACEHOLDER = 'roverqa-github-app:';

/**
 * An app request GitHub answered with a status we have no special case for: GitHub's own reason, what to do, and
 * `github_status` so a 5xx or 429 counts as temporary (auto-filing retries it).
 */
function appFailure(status: number, data: unknown, doing: string, repo: string): ControlError {
  const m = data && typeof data === 'object' && 'message' in data ? data.message : null;
  const said = typeof m === 'string' && m ? redactTokens(m) : '';
  const next =
    status >= 500 || status === 429 || /rate limit/i.test(said)
      ? 'GitHub is busy or down: retry in a minute'
      : status === 403
        ? forbiddenAdvice(said, repo, 'app')
        : `check the app's installation on GitHub, or reconnect GitHub in ${GITHUB_SETTINGS}`;
  return new ControlError('unavailable', `GitHub answered ${status} ${doing}${said ? ` (${said})` : ''}: ${next}`, {
    github_status: status,
  });
}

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

  /** Token for a project's repo: installation token, else PAT, else `unavailable`. */
  async getGitHubToken(project: Pick<ProjectConfig, 'github'> & { id?: string }): Promise<GitHubAuth> {
    const gh = project.github;
    if (!gh) throw noGitHubRepo();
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
    const pat = this.d.secrets.resolve(gh.token_ref);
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
      `no GitHub credentials for ${gh.repo}: connect GitHub in ${GITHUB_SETTINGS}, or set ${gh.token_ref}`,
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
    const res = await githubFetch(this.d.fetch, `${this.d.apiBase}${path}`, {
      method,
      token: appJwt(app.id, app.pem, this.d.now()),
      body,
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
        `GitHub rejected the app ${app.slug} (deleted, or its key was revoked): reconnect GitHub in ${GITHUB_SETTINGS}`,
      );
    if (r.status === 404)
      throw new ControlError(
        'unavailable',
        `the GitHub App ${app.slug} is not installed on ${repo}: install it at https://github.com/apps/${app.slug}/installations/new`,
      );
    if (r.status >= 300 || !r.data?.id) throw appFailure(r.status, r.data, `looking up the app installation for ${repo}`, repo);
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
      throw new ControlError('unavailable', `GitHub rejected the app ${app.slug}: reconnect GitHub in ${GITHUB_SETTINGS}`);
    if (r.status === 404 || r.status === 422)
      throw new ControlError(
        'unavailable',
        `the GitHub App ${app.slug} has no access to ${repo}: add the repo to the app's installation on GitHub`,
      );
    if (r.status !== 201 && r.status !== 200) throw appFailure(r.status, r.data, `creating an installation token for ${repo}`, repo);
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

  // ------------------------------------------------------------------------------------ the one way to call GitHub

  /**
   * A REST client for a repo. Every request resolves the token right before it leaves control (app installation
   * token, else the PAT behind `token_ref`) and, when GitHub rejects an installation token (401: revoked or
   * rotated), mints a fresh one and sends it once more. The filer, the test issue, the status route and the Health
   * check all reach GitHub through this.
   */
  client(gh: Target): GitHubClient {
    let kind: GitHubAuthKind | null = null;
    const transport = this.transport(gh, (a) => {
      kind = a.kind;
    });
    return new GitHubClient(`${PLACEHOLDER}${gh.token_ref}`, gh.repo, transport, this.d.apiBase, GITHUB_TIMEOUT_MS, () => kind);
  }

  /** One request to `path` (under the API base) for a repo, through the same transport; with the auth it used. */
  async request(gh: Target, method: string, path: string, timeoutMs?: number): Promise<{ auth: GitHubAuth; res: FetchResult }> {
    let auth: GitHubAuth | null = null;
    const res = await githubFetch(
      this.transport(gh, (a) => {
        auth = a;
      }),
      `${this.d.apiBase}${path}`,
      { method, token: `${PLACEHOLDER}${gh.token_ref}` },
      timeoutMs,
    );
    return { auth: auth!, res };
  }

  /** The fetch behind `client` and `request`: the real token per request, one re-mint on a rejected app token. */
  private transport(gh: Target, onAuth?: (auth: GitHubAuth) => void): FetchLike {
    return async (url, init) => {
      const send = async () => {
        const auth = await this.forTarget(gh);
        onAuth?.(auth);
        return { auth, res: await this.d.fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${auth.token}` } }) };
      };
      const first = await send();
      if (first.res.status !== 401 || first.auth.kind !== 'app') return first.res;
      this.invalidate(gh.repo);
      return (await send()).res;
    };
  }
}
