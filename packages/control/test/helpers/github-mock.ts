// In-memory GitHub REST mock for the findings flow (no network): git data API, labels, issues, comments.
import { createHash } from 'node:crypto';
import type { FetchLike } from '../../src/github/client.js';

export interface MockCall {
  method: string;
  path: string;
  body: unknown;
}

export class GitHubMock {
  calls: MockCall[] = [];
  refs = new Map<string, string>();
  blobs = new Map<string, Buffer>();
  trees = new Map<string, { path: string; sha: string }[]>();
  commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  labels = new Set<string>();
  issues: { number: number; title: string; body: string; labels: string[]; state: string }[] = [];
  comments: { issue: number; body: string }[] = [];
  /** Respond with this status to every call whose path contains the key (failure injection). */
  failOn = new Map<string, number>();
  /**
   * A brand-new repo with no commits, as GitHub has it: git data calls answer 409 "Git Repository is empty." until the
   * contents API creates the first commit.
   */
  empty = false;

  private sha(s: string): string {
    return createHash('sha1').update(s).digest('hex');
  }

  /** Files on a branch: path → content. */
  filesAt(commitSha: string): Map<string, Buffer> {
    const c = this.commits.get(commitSha)!;
    return new Map(this.trees.get(c.tree)!.map((e) => [e.path, this.blobs.get(e.sha)!]));
  }

  readonly fetch: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ method: init.method, path, body });
    const reply = (status: number, data: unknown = {}) => ({
      status,
      ok: status < 300,
      json: async () => data,
      text: async () => JSON.stringify(data),
    });
    for (const [k, s] of this.failOn) if (path.includes(k)) return reply(s, { message: 'injected failure' });
    if (init.headers.authorization !== 'Bearer test-token') return reply(401, { message: 'Bad credentials' });
    // The repo itself (the status route and the Health check read it): issues on, write access.
    if (init.method === 'GET' && /^\/repos\/[^/]+\/[^/]+$/.test(path)) return reply(200, { has_issues: true, permissions: { push: true } });
    const m = path.match(/^\/repos\/[^/]+\/[^/]+(\/.*)$/);
    if (!m) return reply(404);
    const p = m[1]!;
    const M = init.method;
    let r: string[] = [];
    if (this.empty && p.startsWith('/git/')) return reply(409, { message: 'Git Repository is empty.', status: '409' });
    if (M === 'PUT' && p.startsWith('/contents/')) {
      const buf = Buffer.from(body.content, 'base64');
      const blob = this.sha(`blob${buf.toString('base64')}`);
      this.blobs.set(blob, buf);
      const tree = this.sha(`tree${p}${blob}`);
      this.trees.set(tree, [{ path: p.slice('/contents/'.length), sha: blob }]);
      const head = body.branch ? this.refs.get(body.branch) : undefined;
      const sha = this.sha(`commit${JSON.stringify(body)}${this.commits.size}`);
      this.commits.set(sha, { tree, parents: head ? [head] : [], message: body.message });
      this.refs.set(body.branch ?? 'main', sha);
      this.empty = false;
      return reply(201, { commit: { sha } });
    }
    const on = (re: RegExp): boolean => {
      const m = p.match(re);
      if (m) r = [...m];
      return m !== null;
    };
    if (M === 'GET' && on(/^\/git\/ref\/heads\/(.+)$/)) {
      const sha = this.refs.get(r[1]!);
      return sha ? reply(200, { object: { sha } }) : reply(404, { message: 'Not Found' });
    }
    if (M === 'GET' && on(/^\/git\/commits\/(\w+)$/)) return reply(200, { tree: { sha: this.commits.get(r[1]!)!.tree } });
    if (M === 'POST' && p === '/git/blobs') {
      const buf = Buffer.from(body.content, 'base64');
      const sha = this.sha(`blob${buf.toString('base64')}`);
      this.blobs.set(sha, buf);
      return reply(201, { sha });
    }
    if (M === 'POST' && p === '/git/trees') {
      const base = body.base_tree ? (this.trees.get(body.base_tree) ?? []) : [];
      const entries = [
        ...base.filter((e) => !body.tree.some((n: { path: string }) => n.path === e.path)),
        ...body.tree.map((e: { path: string; sha: string }) => ({ path: e.path, sha: e.sha })),
      ];
      const sha = this.sha(`tree${JSON.stringify(entries)}`);
      this.trees.set(sha, entries);
      return reply(201, { sha });
    }
    if (M === 'POST' && p === '/git/commits') {
      const sha = this.sha(`commit${JSON.stringify(body)}${this.commits.size}`);
      this.commits.set(sha, { tree: body.tree, parents: body.parents, message: body.message });
      return reply(201, { sha });
    }
    if (M === 'POST' && p === '/git/refs') {
      this.refs.set(body.ref.replace('refs/heads/', ''), body.sha);
      return reply(201, {});
    }
    if (M === 'PATCH' && on(/^\/git\/refs\/heads\/(.+)$/)) {
      this.refs.set(r[1]!, body.sha);
      return reply(200, {});
    }
    if (M === 'POST' && p === '/labels') {
      if (this.labels.has(body.name)) return reply(422, { message: 'already_exists' });
      this.labels.add(body.name);
      return reply(201, {});
    }
    if (M === 'POST' && p === '/issues') {
      const number = this.issues.length + 1;
      this.issues.push({ number, title: body.title, body: body.body, labels: body.labels, state: 'open' });
      return reply(201, { number, html_url: `https://github.com/example-org/taskboard/issues/${number}` });
    }
    if (M === 'GET' && p === '/issues') {
      // Newest first, as `sort=created&direction=desc` asks.
      return reply(
        200,
        [...this.issues].reverse().map((i) => ({
          number: i.number,
          state: i.state,
          body: i.body,
          html_url: `https://github.com/example-org/taskboard/issues/${i.number}`,
        })),
      );
    }
    if (M === 'GET' && on(/^\/issues\/(\d+)$/)) {
      const issue = this.issues.find((i) => i.number === Number(r[1]));
      if (!issue) return reply(404, { message: 'Not Found' });
      return reply(200, { number: issue.number, state: issue.state, body: issue.body, labels: issue.labels.map((name) => ({ name })) });
    }
    if (M === 'PATCH' && on(/^\/issues\/(\d+)$/)) {
      const issue = this.issues.find((i) => i.number === Number(r[1]));
      if (!issue) return reply(404, { message: 'Not Found' });
      if (body.state) issue.state = body.state;
      if (typeof body.body === 'string') issue.body = body.body;
      if (Array.isArray(body.labels)) issue.labels = body.labels;
      return reply(200, { number: issue.number, state: issue.state });
    }
    if (M === 'POST' && on(/^\/issues\/(\d+)\/comments$/)) {
      this.comments.push({ issue: Number(r[1]), body: body.body });
      return reply(201, {});
    }
    return reply(404, { message: `mock: no route for ${M} ${p}` });
  };
}
