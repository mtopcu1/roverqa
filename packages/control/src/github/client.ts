// Minimal GitHub REST client: just what the findings flow needs (git data API for the evidence branch, issues,
// comments, labels). `fetch` is injectable, so tests run against a mocked API with no network.
import { z } from 'zod';

export interface FetchResult {
  status: number;
  ok: boolean;
  /** Response headers; the global fetch has them, small test mocks may not. */
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchResult>;

/**
 * Every GitHub request gives up after this long. Without a bound, a GitHub that accepts the connection and never
 * answers stalls the caller (issue filing runs one finding at a time) until undici's 5-minute header timeout.
 */
export const GITHUB_TIMEOUT_MS = 30_000;

/** The headers every GitHub REST request sends; `token` null for the unauthenticated app-manifest exchange. */
export function githubHeaders(token: string | null, hasBody = false): Record<string, string> {
  return {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'roverqa',
    ...(hasBody ? { 'content-type': 'application/json' } : {}),
  };
}

/**
 * One GitHub REST request: the standard headers, a JSON body, and a timeout. Every call to GitHub goes through this
 * (the REST client, the app JWT requests, the app setup routes). A timeout throws an Error that says so.
 */
export async function githubFetch(
  fetchImpl: FetchLike,
  url: string,
  init: { method: string; token: string | null; body?: unknown },
  timeoutMs = GITHUB_TIMEOUT_MS,
): ReturnType<FetchLike> {
  const hasBody = init.body !== undefined;
  try {
    return await fetchImpl(url, {
      method: init.method,
      headers: githubHeaders(init.token, hasBody),
      ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if ((e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError')
      throw new Error(`GitHub did not answer within ${timeoutMs / 1000} s (${init.method} ${new URL(url).pathname})`);
    throw e;
  }
}

/** How control authenticated to GitHub: the connected GitHub App, or a personal access token. */
export type GitHubAuthKind = 'app' | 'pat';

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
    extra: { auth?: GitHubAuthKind | null; retryAfterS?: number | null } = {},
  ) {
    super(`GitHub ${status} on ${path}: ${redactTokens(message)}`);
    /** GitHub's own message (the `message` and `errors` of its JSON error body when there is one), tokens redacted. */
    this.detail = redactTokens(githubMessage(message, status));
    this.auth = extra.auth ?? null;
    this.retryAfterS = extra.retryAfterS ?? null;
  }
  readonly detail: string;
  /** The credential the request used, when known: the advice differs for an app and a token. */
  readonly auth: GitHubAuthKind | null;
  /** Seconds GitHub asked to wait (`retry-after`, or until `x-ratelimit-reset`), when it said. */
  readonly retryAfterS: number | null;
}

/** The repo has no commits yet: GitHub answers git data calls with 409 "Git Repository is empty.". */
export const isEmptyRepoError = (e: unknown): e is GitHubError =>
  e instanceof GitHubError && e.status === 409 && /repository is empty/i.test(e.message);

/**
 * GitHub token shapes (classic, fine-grained, app installation, OAuth, refresh) and bearer headers. The shapes match
 * anywhere, not only between word boundaries: `token%3Dghs_…` (a URL-encoded query) has a letter right before one.
 */
export function redactTokens(s: string): string {
  return s
    .replace(/(?:gh[opusr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|v1\.[0-9a-f]{40})/g, '‹token›')
    .replace(/\b(bearer|token)\s+[A-Za-z0-9._-]{8,}/gi, '$1 ‹token›');
}

const STATUS_TEXT: Record<number, string> = {
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/** GitHub's JSON error body: `message`, and for a 422 the `errors` that say which field it rejected. */
const ErrorBody = z.object({
  message: z.string().min(1),
  errors: z
    .array(z.union([z.string(), z.object({ message: z.string(), resource: z.string(), field: z.string(), code: z.string() }).partial()]))
    .catch([]),
});

/** One entry of a 422's `errors`: GitHub's message, else the resource, field and code ("Label name: invalid"). */
function validationError(x: z.infer<typeof ErrorBody>['errors'][number]): string {
  if (typeof x === 'string') return x;
  if (x.message) return x.message;
  const what = [x.resource, x.field].filter(Boolean).join(' ') || 'request';
  return `${what}: ${(x.code ?? 'invalid').replace(/_/g, ' ')}`;
}

/** GitHub's reason from an error body: the JSON `message` plus each `errors` entry; an HTML page becomes its status. */
function githubMessage(text: string, status: number): string {
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {}
  const body = ErrorBody.safeParse(json);
  if (body.success) {
    const errors = body.data.errors.map(validationError);
    return errors.length ? `${body.data.message}: ${errors.join('; ')}` : body.data.message;
  }
  // A proxy's or GitHub's own HTML error page: markup is no use in a message.
  // nosemgrep: regex_dos -- constant, no nested quantifiers: linear
  if (/<\s*(html|body|head|h1|!doctype)/i.test(text)) return STATUS_TEXT[status] ?? 'an error page instead of an answer';
  return text.replace(/\s+/g, ' ').trim().slice(0, 300) || 'no details';
}

/** Seconds to wait from `retry-after` or `x-ratelimit-reset` (epoch seconds), or null when GitHub didn't say. */
function retryAfterS(res: FetchResult, nowMs: number): number | null {
  const after = Number(res.headers?.get('retry-after') ?? Number.NaN);
  if (Number.isFinite(after) && after >= 0) return after;
  const reset = Number(res.headers?.get('x-ratelimit-reset') ?? Number.NaN);
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, Math.ceil(reset - nowMs / 1000));
  return null;
}

export interface EvidenceFile {
  /** Path inside the repo, e.g. rover/fnd_x/01-step.png. */
  path: string;
  content: Buffer;
}

/** Evidence commits in flight per repo and branch: they go one after the other (see commitFiles). */
const branchChains = new Map<string, Promise<unknown>>();

/** Lost ref races retried per commit: another writer (a second control, a person) moved the branch meanwhile. */
const REF_RACE_RETRIES = 3;

/** GitHub refused a ref update or creation because the branch moved (or appeared) since we read it. */
const isRefRace = (e: unknown): boolean =>
  e instanceof GitHubError && e.status === 422 && /fast.?forward|reference already exists/i.test(e.message);

export class GitHubClient {
  constructor(
    private readonly token: string,
    readonly repo: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly apiBase = 'https://api.github.com',
    private readonly timeoutMs = GITHUB_TIMEOUT_MS,
    /** The credential the last request used (app or personal token), for the advice in an error. */
    private readonly authKind: () => GitHubAuthKind | null = () => null,
  ) {}

  private async req<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T }> {
    const res = await githubFetch(this.fetchImpl, `${this.apiBase}${path}`, { method, token: this.token, body }, this.timeoutMs);
    if (!res.ok && !okStatuses.includes(res.status)) {
      const text = (await res.text().catch(() => '')).split(this.token).join('‹token›');
      throw new GitHubError(res.status, path, text.slice(0, 1000), {
        auth: this.authKind(),
        retryAfterS: retryAfterS(res, Date.now()),
      });
    }
    if (res.status === 204) return { status: res.status, data: null as T };
    const data = (await res.json().catch(() => undefined)) as T | undefined;
    // A 2xx that isn't JSON (a proxy's login page, a cut-off body) would only fail later as a TypeError on `data.x`.
    if (data === undefined && res.ok) throw new GitHubError(res.status, path, 'unexpected response: the body is not JSON');
    return { status: res.status, data: (data ?? null) as T };
  }

  private r(path: string): string {
    return `/repos/${this.repo}${path}`;
  }

  /** Head commit sha of a branch, or null if the branch doesn't exist (or the repo has no commits at all). */
  async branchHead(branch: string): Promise<string | null> {
    try {
      const { status, data } = await this.req<{ object: { sha: string } }>('GET', this.r(`/git/ref/heads/${branch}`), undefined, [404]);
      return status === 404 ? null : data.object.sha;
    } catch (e) {
      if (isEmptyRepoError(e)) return null;
      throw e;
    }
  }

  /**
   * Commit files onto `branch` (created as an orphan branch with only Rover's evidence if it doesn't exist).
   * Returns the new commit sha; image links use raw/<sha>/<path> so they stay valid when the branch moves on.
   *
   * An empty repo (no commits) rejects the git data API with 409, so Rover first gives it a root commit on `branch`
   * through the contents API (the documented way to create the first commit), then commits on top of it as usual.
   *
   * Commits to one branch go one after the other: two findings filed at once would both build on the same head, and
   * GitHub refuses the second ref update (422, not a fast-forward). A race lost to another writer anyway is retried
   * from the new head.
   */
  commitFiles(branch: string, files: EvidenceFile[], message: string): Promise<string> {
    const key = `${this.apiBase} ${this.repo} ${branch}`;
    const prev = branchChains.get(key) ?? Promise.resolve();
    const next = prev.then(
      () => this.commitWithRetry(branch, files, message),
      () => this.commitWithRetry(branch, files, message),
    );
    const settled = next.catch(() => {});
    branchChains.set(key, settled);
    void settled.then(() => {
      if (branchChains.get(key) === settled) branchChains.delete(key);
    });
    return next;
  }

  private async commitWithRetry(branch: string, files: EvidenceFile[], message: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      try {
        try {
          return await this.commitOnto(branch, await this.branchHead(branch), files, message);
        } catch (e) {
          if (!isEmptyRepoError(e)) throw e;
          return await this.commitOnto(branch, await this.seedEmptyRepo(branch), files, message);
        }
      } catch (e) {
        if (!isRefRace(e) || attempt >= REF_RACE_RETRIES) throw e;
      }
    }
  }

  /** Root commit with one README on `branch` in a repo with no commits; returns its sha. */
  async seedEmptyRepo(branch: string): Promise<string> {
    const readme = Buffer.from(
      '# Rover QA evidence\n\nScreenshots, replays and repro PDFs that Rover QA links from its issues. Rover only writes here.\n',
    );
    const { data } = await this.req<{ commit: { sha: string } }>('PUT', this.r('/contents/rover/README.md'), {
      message: 'rover: start the evidence branch',
      content: readme.toString('base64'),
      branch,
    });
    return data.commit.sha;
  }

  private async commitOnto(branch: string, head: string | null, files: EvidenceFile[], message: string): Promise<string> {
    let baseTree: string | undefined;
    if (head) baseTree = (await this.req<{ tree: { sha: string } }>('GET', this.r(`/git/commits/${head}`))).data.tree.sha;
    const tree: { path: string; mode: '100644'; type: 'blob'; sha: string }[] = [];
    for (const f of files) {
      const { data } = await this.req<{ sha: string }>('POST', this.r('/git/blobs'), {
        content: f.content.toString('base64'),
        encoding: 'base64',
      });
      tree.push({ path: f.path, mode: '100644', type: 'blob', sha: data.sha });
    }
    const t = await this.req<{ sha: string }>('POST', this.r('/git/trees'), { tree, ...(baseTree ? { base_tree: baseTree } : {}) });
    const c = await this.req<{ sha: string }>('POST', this.r('/git/commits'), {
      message,
      tree: t.data.sha,
      parents: head ? [head] : [],
    });
    if (head) await this.req('PATCH', this.r(`/git/refs/heads/${branch}`), { sha: c.data.sha, force: false });
    else await this.req('POST', this.r('/git/refs'), { ref: `refs/heads/${branch}`, sha: c.data.sha });
    return c.data.sha;
  }

  /** Create labels that don't exist yet (422 = already there). */
  async ensureLabels(labels: { name: string; color: string; description: string }[]): Promise<void> {
    for (const l of labels) await this.req('POST', this.r('/labels'), l, [422]);
  }

  async createIssue(p: { title: string; body: string; labels: string[] }): Promise<{ number: number; html_url: string }> {
    return (await this.req<{ number: number; html_url: string }>('POST', this.r('/issues'), p)).data;
  }

  /**
   * The newest open issue among the last `recent` created whose body contains `marker`, or null. Listing is
   * read-after-write consistent, unlike the search API, so an issue created a moment ago is found.
   */
  async findRecentIssue(marker: string, recent = 50): Promise<{ number: number; html_url: string } | null> {
    const { data } = await this.req<{ number: number; html_url: string; state?: string; body?: string | null; pull_request?: unknown }[]>(
      'GET',
      this.r(`/issues?state=open&sort=created&direction=desc&per_page=${recent}`),
    );
    const hit = (data ?? []).find((i) => !i.pull_request && i.state !== 'closed' && (i.body ?? '').includes(marker));
    return hit ? { number: hit.number, html_url: hit.html_url } : null;
  }

  async comment(issue: number, body: string): Promise<void> {
    await this.req('POST', this.r(`/issues/${issue}/comments`), { body });
  }

  /** State, label names and body of one issue. */
  async getIssue(issue: number): Promise<{ state: 'open' | 'closed'; labels: string[]; body: string }> {
    const d = (
      await this.req<{ state: string; labels: (string | { name: string })[]; body?: string | null }>('GET', this.r(`/issues/${issue}`))
    ).data;
    return {
      state: d.state === 'closed' ? 'closed' : 'open',
      labels: (d.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
      body: d.body ?? '',
    };
  }

  /** Replace an issue's body and labels (the same issue: no new one is opened). */
  async updateIssue(issue: number, p: { body: string; labels: string[] }): Promise<void> {
    await this.req('PATCH', this.r(`/issues/${issue}`), p);
  }

  async closeIssue(issue: number): Promise<void> {
    await this.req('PATCH', this.r(`/issues/${issue}`), { state: 'closed', state_reason: 'not_planned' });
  }

  /** Raw link that renders images in private repos for members (spike S0: raw/<commit-sha>/<path>). */
  rawUrl(sha: string, path: string): string {
    return `https://github.com/${this.repo}/raw/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
  }
}
