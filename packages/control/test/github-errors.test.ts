// GitHub failures are told apart: a network failure says "can't reach", a code bug or a strange answer does not.
import { describe, expect, it } from 'vitest';
import { type FetchLike, GitHubClient, GitHubError } from '../src/github/client.js';
import { githubControlError } from '../src/github/errors.js';

const REPO = 'acme/sample-app';

describe('GitHub errors', () => {
  it('a TypeError from our own code is not reported as a network problem', () => {
    const bug = new TypeError("Cannot read properties of null (reading 'sha')");
    expect(githubControlError(bug, REPO)).toBeNull();
  });

  it('a fetch that failed to connect is "can\'t reach"', () => {
    const down = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    expect(githubControlError(down, REPO)?.message).toMatch(/can't reach api\.github\.com/);
  });

  it('a request that timed out is "can\'t reach"', () => {
    const slow = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    expect(githubControlError(slow, REPO)?.message).toMatch(/can't reach api\.github\.com/);
  });

  it('a 2xx answer that is not JSON is a GitHubError, not a crash later', async () => {
    const html: FetchLike = async () => ({
      status: 200,
      ok: true,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
      text: async () => '<html>proxy login</html>',
    });
    const err = await new GitHubClient('tok', REPO, html).createIssue({ title: 't', body: 'b', labels: [] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHubError);
    expect((err as GitHubError).message).toMatch(/unexpected response/);
  });
});

/** A GitHub error answer as the client sees it: status, JSON or text body, optional headers. */
const answer =
  (status: number, body: unknown, headers: Record<string, string> = {}): FetchLike =>
  async () => ({
    status,
    ok: false,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

async function failure(status: number, body: unknown, opts: { headers?: Record<string, string>; kind?: 'app' | 'pat' } = {}) {
  const client = new GitHubClient('tok', REPO, answer(status, body, opts.headers), undefined, undefined, () => opts.kind ?? null);
  const e = await client.createIssue({ title: 't', body: 'b', labels: [] }).catch((x: unknown) => x);
  return githubControlError(e, REPO)!;
}

describe('GitHub error advice', () => {
  it("GitHub's own 409 is unavailable, not a conflict with the finding", async () => {
    const e = await failure(409, { message: 'Git Repository is empty.' });
    expect(e.code).toBe('unavailable');
    expect(e.details).toMatchObject({ github_status: 409 });
  });

  it('a 403 for a personal token asks for token permissions, not a GitHub App', async () => {
    const e = await failure(403, { message: 'Resource not accessible by personal access token' }, { kind: 'pat' });
    expect(e.message).not.toMatch(/GitHub App/);
    expect(e.message).toMatch(/token needs Issues: read\/write and Contents: read\/write on acme\/sample-app/);
  });

  it('a 403 for the app asks for the app permissions', async () => {
    const e = await failure(403, { message: 'Resource not accessible by integration' }, { kind: 'app' });
    expect(e.message).toMatch(/GitHub App needs/);
  });

  it('a suspended installation, SAML enforcement and an IP allow list each get their own advice', async () => {
    expect((await failure(403, { message: 'This installation has been suspended' }, { kind: 'app' })).message).toMatch(/unsuspend/);
    const saml = await failure(403, { message: 'Resource protected by organization SAML enforcement.' }, { kind: 'pat' });
    expect(saml.message).toMatch(/single sign-on/);
    expect(saml.message).not.toMatch(/needs read/);
    const ip = await failure(403, {
      message: 'Although you appear to have the correct authorization credentials, the organization has an IP allow list enabled',
    });
    expect(ip.message).toMatch(/control's outgoing IP address/);
  });

  it('a 404 for a personal token does not mention installing an app', async () => {
    const e = await failure(404, { message: 'Not Found' }, { kind: 'pat' });
    expect(e.message).not.toMatch(/GitHub App/);
    expect(e.message).toMatch(/token can see this repo/);
  });

  it('names the real settings section', async () => {
    for (const status of [401, 403, 404]) {
      const e = await failure(status, { message: 'x' });
      expect(e.message).not.toMatch(/Issue repo|Settings › GitHub(?! &)/);
    }
    expect((await failure(401, { message: 'Bad credentials' }, { kind: 'app' })).message).toContain('Settings → GitHub & issues');
  });

  it("a 422 keeps GitHub's reason", async () => {
    const tooLong = await failure(422, {
      message: 'Validation Failed',
      errors: [{ resource: 'Issue', code: 'custom', field: 'body', message: 'body is too long (maximum is 65536 characters)' }],
    });
    expect(tooLong.message).toContain('Validation Failed: body is too long (maximum is 65536 characters)');
    const label = await failure(422, { message: 'Validation Failed', errors: [{ resource: 'Label', code: 'invalid', field: 'name' }] });
    expect(label.message).toContain('Label name: invalid');
  });

  it('a 5xx HTML page is reduced to its status, never raw markup', async () => {
    const e = await failure(502, '<html><body><h1>502 Bad Gateway</h1>\n<p>nginx</p></body></html>');
    expect(e.message).not.toMatch(/[<>]/);
    expect(e.message).toContain('502 Bad Gateway');
    expect(e.message).toContain('retry in a minute');
  });

  it('a 429 is a rate limit with the time to wait', async () => {
    const e = await failure(429, { message: 'You have exceeded a secondary rate limit.' }, { headers: { 'retry-after': '120' } });
    expect(e.message).toMatch(/rate limit/);
    expect(e.message).toMatch(/wait 2 min/);
    expect(e.details).toMatchObject({ github_status: 429 });
  });

  it('a 410 says to enable Issues', async () => {
    const e = await failure(410, { message: 'Issues are disabled for this repo' });
    expect(e.message).toMatch(/enable Issues/);
  });
});
