// Minimal GitHub REST client: just what the findings flow needs (git data API for the evidence branch, issues,
// comments, labels). `fetch` is injectable, so tests run against a mocked API with no network.

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  ok: boolean;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(`GitHub ${status} on ${path}: ${message}`);
  }
}

export interface EvidenceFile {
  /** Path inside the repo, e.g. rover/fnd_x/01-step.png. */
  path: string;
  content: Buffer;
}

export class GitHubClient {
  constructor(
    private readonly token: string,
    readonly repo: string,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly apiBase = 'https://api.github.com',
  ) {}

  private async req<T>(method: string, path: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; data: T }> {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'roverqa',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok && !okStatuses.includes(res.status)) {
      const text = await res.text().catch(() => '');
      throw new GitHubError(res.status, path, text.slice(0, 300));
    }
    const data = res.status === 204 ? (null as T) : ((await res.json().catch(() => null)) as T);
    return { status: res.status, data };
  }

  private r(path: string): string {
    return `/repos/${this.repo}${path}`;
  }

  /** Head commit sha of a branch, or null if the branch doesn't exist. */
  async branchHead(branch: string): Promise<string | null> {
    const { status, data } = await this.req<{ object: { sha: string } }>('GET', this.r(`/git/ref/heads/${branch}`), undefined, [404]);
    return status === 404 ? null : data.object.sha;
  }

  /**
   * Commit files onto `branch` (created as an orphan branch with only Rover's evidence if it doesn't exist).
   * Returns the new commit sha; image links use raw/<sha>/<path> so they stay valid when the branch moves on.
   */
  async commitFiles(branch: string, files: EvidenceFile[], message: string): Promise<string> {
    const head = await this.branchHead(branch);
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

  blobUrl(sha: string, path: string): string {
    return `https://github.com/${this.repo}/blob/${sha}/${path.split('/').map(encodeURIComponent).join('/')}`;
  }
}
